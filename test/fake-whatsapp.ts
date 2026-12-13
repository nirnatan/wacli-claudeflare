import { EventEmitter } from 'node:events'
import { DisconnectReason } from 'baileys'
import type { AuthenticationCreds } from 'baileys'
import type { CreateSocket, WaSocket } from '../src/wa/socket-options'

const boom = (statusCode: number, message: string) => Object.assign(new Error(message), { output: { statusCode } })

type Outcome<T> = { kind: 'resolve'; value: T } | { kind: 'reject'; error: Error } | { kind: 'hang' }

function settle<T>(outcome: Outcome<T>): Promise<T> {
	if (outcome.kind === 'resolve') return Promise.resolve(outcome.value)
	if (outcome.kind === 'reject') return Promise.reject(outcome.error)
	return new Promise<T>(() => {})
}

/** Copies what Baileys' socket does that the session relies on; the test plays WhatsApp's side. */
export class FakeSocket implements WaSocket {
	readonly ev = new EventEmitter()
	readonly calls: string[] = []
	readonly creds: AuthenticationCreds
	logoutOutcome: Outcome<void> = { kind: 'resolve', value: undefined }
	pairingCode: Outcome<string> = { kind: 'resolve', value: 'ABCD1234' }
	#closed = false

	constructor(creds: AuthenticationCreds) {
		this.creds = creds
		this.ev.on('creds.update', (update: Partial<AuthenticationCreds>) => Object.assign(creds, update)) // registered inside makeWASocket, before any caller
	}

	get closed(): boolean {
		return this.#closed
	}

	end(error: Error | undefined): void {
		if (this.#closed) return
		this.#closed = true
		this.calls.push('end')
		queueMicrotask(() => this.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error, date: new Date() } })) // Baileys emits after awaiting the ws close
	}

	async logout(): Promise<void> {
		this.calls.push('logout')
		await settle(this.logoutOutcome)
		this.end(boom(DisconnectReason.loggedOut, 'Intentional Logout'))
	}

	requestPairingCode(phone: string): Promise<string> {
		this.calls.push(`code:${phone}`)
		this.creds.me = { id: `${phone}@s.whatsapp.net`, name: '~' }
		this.ev.emit('creds.update', this.creds)
		return settle(this.pairingCode)
	}

	offerQr(qr: string): void {
		this.ev.emit('connection.update', { qr })
	}

	accept(jid: string): void {
		this.ev.emit('creds.update', { me: { id: jid }, account: { details: new Uint8Array([1]) }, platform: 'web' })
		this.ev.emit('connection.update', { isNewLogin: true, qr: undefined })
	}

	open(): void {
		this.ev.emit('creds.update', { me: { ...this.creds.me, lid: '1@lid' } })
		this.ev.emit('connection.update', { connection: 'open' })
	}

	close(statusCode: number, message = 'closed by WhatsApp'): void {
		this.end(boom(statusCode, message))
	}
}

export class FakeWhatsApp {
	readonly sockets: FakeSocket[] = []
	version: Outcome<void> = { kind: 'resolve', value: undefined }

	readonly createSocket: CreateSocket = async ({ creds }) => {
		try {
			await settle(this.version)
		} catch (err) {
			return { ok: false, stage: 'version', error: (err as Error).message }
		}
		const socket = new FakeSocket(creds)
		this.sockets.push(socket)
		return { ok: true, socket, version: [2, 3000, 1] }
	}

	get last(): FakeSocket {
		const socket = this.sockets.at(-1)
		if (!socket) throw new Error('no socket was created')
		return socket
	}
}
