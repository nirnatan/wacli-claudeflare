import { EventEmitter } from 'node:events'
import { DisconnectReason, makeEventBuffer } from 'baileys'
import type { AuthenticationCreds, BaileysEventMap, BinaryNode, GroupMetadata, WAMessage } from 'baileys'
import { describeError } from '../src/wa/errors'
import { socketLogger } from '../src/wa/socket-options'
import type { CreateSocket, LoggerTally, WaSocket } from '../src/wa/socket-options'

const boom = (statusCode: number, message: string) => Object.assign(new Error(message), { output: { statusCode } })

export const hang = <T>(): Promise<T> => new Promise<T>(() => {})

export const fail = (message: string) => (): Promise<never> => Promise.reject(new Error(message))

/**
 * Copies what Baileys' socket does that the session and the sync rely on; the test plays WhatsApp's side. Its `ev` is Baileys' own event buffer, so
 * the maps `ev.process` hands over are consolidated as on a real socket: a receipt merges into its message, `flush` releases what is buffered, and
 * `end()` destroys the buffer without flushing it.
 *
 * Its group query is Baileys' (`Socket/groups.js` about 23-58): a request that waits for the test to play WhatsApp's answer, then `groups.update` through
 * this buffer with the whole list, then the same list returned; a socket that ends rejects what is still waiting, as Baileys' query does when the
 * WebSocket closes. It does not model what only a live run proves: that the IQ is accepted, the shape of a real answer (participants, LIDs), and
 * how long it takes.
 *
 * What it does not model, which only a live check proves: a rejected phone number, an expired code, a failed request, Baileys' decryption, the
 * offline queue's size and its processing ten stanzas at a time, what WhatsApp redelivers, and any crypto. It runs none of Baileys' socket code;
 * `deliver`, `receive` and `liveMessage` imitate the paths a message takes, and `receive` records the receipt that Baileys sends before it emits.
 */
export class FakeSocket implements WaSocket {
	readonly logged: LoggerTally = { written: 0, dropped: 0 }
	readonly logger = socketLogger(this.logged) // the logger the service gives Baileys: a test calls it as Baileys' socket code would
	readonly ev = makeEventBuffer(this.logger) // so the buffer's own warnings are real lines
	readonly ws = new EventEmitter() // Baileys' frame emitter: only the `CB:ib` the service listens to is played
	readonly calls: string[] = []
	readonly groupQueries: PromiseWithResolvers<Record<string, GroupMetadata>>[] = [] // one for each `groupFetchAllParticipating` call that no answer has settled
	readonly creds: AuthenticationCreds
	sendLogout: () => Promise<void> = async () => {}
	sendPairingRequest: () => Promise<string> = async () => 'ABCD1234'
	closeWs: () => Promise<void> = async () => {} // the WebSocket close that `end()` awaits: a test runs Baileys' work still in flight here
	#closed = false

	constructor(creds: AuthenticationCreds) {
		this.creds = creds
		this.ev.on('creds.update', (update: Partial<AuthenticationCreds>) => Object.assign(creds, update)) // registered inside makeWASocket, before any caller
		this.ev.on('connection.update', ({ receivedPendingNotifications }) => {
			if (!receivedPendingNotifications) return
			this.ev.buffer() // `Socket/chats.js` about 1050-1073, with history off: buffer again at once, flush on the next macrotask. Registered before the connection's own listener, as Baileys' is
			setTimeout(() => this.ev.flush(), 0)
		})
		const flush = this.ev.flush.bind(this.ev)
		this.ev.flush = () => {
			this.calls.push('flush')
			return flush()
		}
		const destroy = this.ev.destroy.bind(this.ev)
		this.ev.destroy = () => {
			this.calls.push('destroy')
			destroy()
		}
	}

	get closed(): boolean {
		return this.#closed
	}

	end(error: Error | undefined): void {
		if (this.#closed) return
		this.#closed = true
		this.calls.push('end')
		for (const query of this.groupQueries.splice(0)) query.reject(error ?? boom(DisconnectReason.connectionClosed, 'Connection Closed')) // `Socket/socket.js` about 86-110: the close rejects a query that waits
		void this.#teardown(error)
	}

	/** Baileys' `end()` order (`Socket/socket.js` about 472-507): await the WebSocket close, announce the close, then destroy the buffer. */
	async #teardown(error: Error | undefined): Promise<void> {
		await this.closeWs()
		this.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error, date: new Date() } })
		this.ev.removeAllListeners('connection.update')
		this.ev.destroy() // drops what is buffered and removes every listener
	}

	async logout(): Promise<void> {
		this.calls.push('logout')
		await this.sendLogout()
		this.end(boom(DisconnectReason.loggedOut, 'Intentional Logout'))
	}

	requestPairingCode(phone: string): Promise<string> {
		this.calls.push(`code:${phone}`)
		this.creds.me = { id: `${phone}@s.whatsapp.net`, name: '~' }
		this.ev.emit('creds.update', this.creds)
		return this.sendPairingRequest()
	}

	async groupFetchAllParticipating(): Promise<Record<string, GroupMetadata>> {
		this.calls.push('groups')
		const query = Promise.withResolvers<Record<string, GroupMetadata>>()
		this.groupQueries.push(query)
		const data = await query.promise
		this.ev.emit('groups.update', Object.values(data)) // `sock.ev.emit`, so it is buffered while Baileys buffers
		return data
	}

	/** WhatsApp answers every waiting group query with these groups. */
	answerGroups(groups: readonly GroupMetadata[]): void {
		const data = Object.fromEntries(groups.map((group) => [group.id, group]))
		for (const query of this.groupQueries.splice(0)) query.resolve(data)
	}

	/** WhatsApp refuses every waiting group query. */
	refuseGroups(message = 'forbidden'): void {
		for (const query of this.groupQueries.splice(0)) query.reject(boom(403, message))
	}

	offerQr(qr: string): void {
		this.ev.emit('connection.update', { qr })
	}

	accept(jid: string): void {
		this.ev.emit('creds.update', { me: { id: jid }, account: { details: new Uint8Array([1]) }, platform: 'web' })
		this.ev.emit('connection.update', { isNewLogin: true, qr: undefined })
	}

	open(): void {
		this.ev.emit('creds.update', { me: { ...this.creds.me, id: this.creds.me?.id ?? '', lid: '1@lid' } })
		this.ev.emit('connection.update', { connection: 'open' })
	}

	close(statusCode: number, message = 'closed by WhatsApp'): void {
		this.end(boom(statusCode, message))
	}

	/** A paired device buffers from the connect (`Socket/socket.js` about 821), and holds everything WhatsApp sends until the queue is sent. */
	startQueue(): void {
		this.ev.buffer()
	}

	/** An event WhatsApp's queue delivers: buffered while the buffer is on, so it reaches `ev.process` inside the next consolidated map. */
	deliver<E extends keyof BaileysEventMap>(event: E, data: BaileysEventMap[E]): void {
		this.ev.emit(event, data)
	}

	/** An `ib` stanza with these children, as Baileys' frame decoder emits it after its own handlers. */
	ib(...children: BinaryNode[]): void {
		this.ws.emit('CB:ib', { tag: 'ib', attrs: { from: 's.whatsapp.net' }, content: children })
	}

	/** The server has sent the whole queue: `CB:ib,,offline` flushes, then announces `receivedPendingNotifications` (`Socket/socket.js` about 832-840). Production never saw it (2026-12-14). */
	queueSent(count = 0): void {
		this.ib({ tag: 'offline', attrs: { count: String(count) } })
		this.ev.flush()
		this.ev.emit('connection.update', { receivedPendingNotifications: true })
	}

	/** A message that arrives while the socket is open: Baileys emits it through a buffered function, which flushes about 100 ms later. */
	liveMessage<E extends keyof BaileysEventMap>(event: E, data: BaileysEventMap[E]): Promise<void> {
		return this.ev.createBufferedFunction(async () => void this.ev.emit(event, data))()
	}

	/** A queued message as `handleMessage` takes it (`Socket/messages-recv.js` about 1410-1433): the receipt goes to WhatsApp first, then the message is emitted through a buffered function. */
	receive(message: WAMessage): Promise<void> {
		this.calls.push(`receipt:${message.key.id}`)
		return this.ev.createBufferedFunction(async () => void this.ev.emit('messages.upsert', { messages: [message], type: 'append' }))()
	}

	/** Work Baileys runs in a buffered function that emits only after `gate`, as an app-state resync does after its fetch: Baileys buffers the whole time. */
	bufferedWork<E extends keyof BaileysEventMap>(gate: Promise<void>, event: E, data: BaileysEventMap[E]): Promise<void> {
		return this.ev.createBufferedFunction(async () => {
			await gate
			this.ev.emit(event, data)
		})()
	}
}

export class FakeWhatsApp {
	readonly sockets: FakeSocket[] = []
	fetchVersion: (signal: AbortSignal) => Promise<void> = async () => {}

	readonly createSocket: CreateSocket = async ({ creds }, signal) => {
		try {
			await this.fetchVersion(signal)
		} catch (err) {
			return { ok: false, stage: 'version', error: describeError(err) }
		}
		signal.throwIfAborted()
		const socket = new FakeSocket(creds)
		this.sockets.push(socket)
		return { ok: true, socket, version: [2, 3000, 1], logged: socket.logged }
	}

	get last(): FakeSocket {
		const socket = this.sockets.at(-1)
		if (!socket) throw new Error('no socket was created')
		return socket
	}
}
