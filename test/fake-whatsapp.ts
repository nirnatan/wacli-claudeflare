import { EventEmitter } from 'node:events'
import { addTransactionCapability, ALL_WA_PATCH_NAMES, assertNodeErrorFree, DisconnectReason, makeEventBuffer, processSyncAction, proto } from 'baileys'
import type { AuthenticationCreds, BaileysEventMap, BinaryNode, Chat, ChatMutation, Contact, GroupMetadata, LIDMapping, SignalKeyStore, WAMessage, WAPatchName } from 'baileys'
import { describeError } from '../src/wa/errors'
import { makeSignalRepository, shouldSyncHistory, socketLogger } from '../src/wa/socket-options'
import type { CreateSocket, LoggerTally, WaSocket } from '../src/wa/socket-options'
import { frames } from '../src/wa/ws-shim'

const { INITIAL_BOOTSTRAP, RECENT, ON_DEMAND } = proto.HistorySync.HistorySyncType

/** What one history chunk carries (`Utils/history.js`): the parts of a `messaging-history.set`, and how far along the sync is. */
export interface HistoryChunk {
	chats?: Chat[]
	contacts?: Contact[]
	messages?: WAMessage[]
	lidPnMappings?: LIDMapping[]
	progress?: number // 100 completes RECENT; below it the 120 s pause timer runs
	download?: Promise<void> // the download and decode of the chunk, which come after its status (`Utils/process-message.js` about 262-275); a rejection is a chunk whose set never comes
	fromMe?: boolean // false: a notification someone else sent, which `processMessage` drops while `upsertMessage` still acts on it
}

const { HISTORY_SYNC_NOTIFICATION } = proto.Message.ProtocolMessage.Type

const boom = (statusCode: number, message: string) => Object.assign(new Error(message), { output: { statusCode } })

export const hang = <T>(): Promise<T> => new Promise<T>(() => {})

export const fail = (message: string) => (): Promise<never> => Promise.reject(new Error(message))

/**
 * Copies what Baileys' socket does that the session and the sync rely on; the test plays WhatsApp's side. Its `ev` is Baileys' own event buffer, so
 * the maps `ev.process` hands over are consolidated as on a real socket: a receipt merges into its message, `flush` releases what is buffered, and
 * `end()` destroys the buffer without flushing it.
 *
 * Its `query` is Baileys' (`Socket/socket.js` about 86-140): it waits for the answer to its id as a `TAG:<id>` frame on `ws`, a close or an error
 * from the WebSocket rejects it, and a timer of `timeoutMs` (Baileys' default 60 s) times it out. The service's own `end()` removes the close
 * listeners before it closes (about 470-510), so a query in flight then stays pending with its timer. The test plays WhatsApp's answer to the
 * group query as the frames a real one is made of, which Baileys' own `extractGroupMetadata` reads. It does not model what only a live run proves: that the IQ is accepted, the shape
 * of a real answer, and how long it takes.
 *
 * History follows `Socket/chats.js` about 917-1115 (`SyncState`): a first connection, the flag with `accountSyncCounter` 0, buffers and waits 20 s
 * for a history notification; the first chunk moves it to `Syncing` and starts a full app-state resync (`fullResyncs`), and once it returns, to
 * `Online`, with a flush and the `creds.update` that sets the counter. A connection with a counter goes `Online` at once. The state moves only from the
 * flag: a chunk handled before it changes nothing, and starts no resync.
 *
 * `resyncAppState` follows `Socket/chats.js` about 410-528: a buffered function that asks with a `w:sync:app:state` query on Baileys' default 60 s
 * wait (answered once `appStateGate` opens), and, when the phone has shared its app-state key (`myAppStateKeyId`), stores a synced version of each
 * collection in the key store, except those in `parked`, and hands each of `appStateMutations` to Baileys' own `processSyncAction`, with the account
 * settings when `isInitialSync` (about 403-408 and 545-548), so an initial sync's chat updates carry Baileys' `conditional` and its buffer holds and
 * drops them as on a real socket; without the key it parks every collection, stores nothing and still resolves. Chunks are handled one at
 * a time, as `handleMessage` holds `messageMutex` (`Socket/messages-recv.js` about 1293-1432), each as `upsertMessage` handles it: the notification in
 * `messages.upsert`, then `messaging-history.status`, then the set once its `download` resolves. `end()` clears both of Baileys' history timers.
 *
 * Each `lid-mapping.update` is stored as Baileys' own listener stores it (`Socket/chats.js` about 1129-1136), through the signal repository the service
 * gives Baileys (`makeSignalRepository`) over the account's key store: two rows a new mapping, written after the map that carried the event.
 *
 * The offline queue (`offlineQueue`) follows WhatsApp as WA Web meets it (WhiskeySockets/Baileys#3014, from `WAWebOfflineHandler`; and #2926, measured
 * on an rc14 account): `<ib><offline_preview count=.../>`, then one batch per `<ib><offline_batch count="N"/></ib>` sent (`batchRequests`), the
 * first of which Baileys' own `offline_preview` handler sends, and the `<ib><offline/>` end marker with the batch that empties the queue (as the
 * upstream test plays it; **inferred**). Each stanza reaches `ws` as a `frame` with an `offline` attribute, then goes the way `receive` takes it.
 *
 * What it does not model, which only a live check proves: a rejected phone number, an expired code, a failed request, Baileys' decryption, the
 * offline queue's processing ten stanzas at a time, that the server holds live stanzas behind an unfinished queue, what WhatsApp redelivers, and any crypto. It runs none of Baileys' socket code;
 * `deliver`, `receive` and `liveMessage` imitate the paths a message takes, and `receive` records the receipt that Baileys sends before it emits.
 */
export class FakeSocket implements WaSocket {
	readonly logged: LoggerTally = { written: 0, dropped: 0 }
	readonly logger = socketLogger(this.logged) // the logger the service gives Baileys: a test calls it as Baileys' socket code would
	readonly ev = makeEventBuffer(this.logger) // so the buffer's own warnings are real lines
	readonly ws = new EventEmitter() // Baileys' frame emitter: only the `CB:ib` the service listens to is played
	readonly calls: string[] = []
	readonly groupQueries: string[] = [] // the ids of the group queries sent, answered or not
	readonly batchRequests: number[] = [] // the count of each `offline_batch` request sent, Baileys' first included
	readonly creds: AuthenticationCreds
	sendLogout: () => Promise<void> = async () => {}
	sendPairingRequest: () => Promise<string> = async () => 'ABCD1234'
	closeWs: () => Promise<void> = async () => {} // the WebSocket close that `end()` awaits: a test runs Baileys' work still in flight here
	appStateGate: Promise<void> = Promise.resolve() // WhatsApp's answer to an app-state sync: a test holds it to play a slow one
	appStateMutations: ChatMutation[] = [] // the decoded mutations of a synced app state
	parked: readonly WAPatchName[] = [] // collections whose patches name a key the phone has not shared: Baileys parks them after `MAX_SYNC_ATTEMPTS` and stores nothing for them
	readonly sent: { jid: string; text: string; messageId: string }[] = [] // what `sendMessage` put on the wire, once for each message id (WhatsApp keeps one message for an id)
	readonly sendAttempts: { jid: string; text: string; messageId: string }[] = [] // every call, a failed one too
	sendFailures: ('before' | 'after')[] = [] // one for each coming call: `before` throws with no frame written (Baileys' `Connection Closed`), `after` writes the frame and then throws (the answer never came)
	echoSent = true // Baileys' `emitOwnEvents`: the sent message is emitted as `messages.upsert`; a test turns it off to play a message the store never got
	sendHold: Promise<void> = Promise.resolve() // a test holds a send in flight
	fullResyncs = 0 // `resyncAppState(ALL_WA_PATCH_NAMES, true)` calls, Baileys' own after a first history chunk or the service's
	readonly #keys: SignalKeyStore
	readonly #signal: ReturnType<typeof makeSignalRepository>
	#handling: Promise<void> = Promise.resolve() // `messageMutex`
	#chunks = 0
	#closed = false
	#sync: 'connecting' | 'awaiting' | 'syncing' | 'online' = 'connecting'
	#awaiting: ReturnType<typeof setTimeout> | undefined
	#paused: ReturnType<typeof setTimeout> | undefined
	#done = { bootstrap: false, recent: false }
	#queue: WAMessage[] = [] // what WhatsApp still holds of the offline queue
	#queueTotal = 0

	constructor(creds: AuthenticationCreds, keys: SignalKeyStore = { get: async () => ({}), set: async () => {} }) {
		this.creds = creds
		this.#keys = keys
		this.#signal = makeSignalRepository({ creds, keys: addTransactionCapability(keys, this.logger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 }) }, this.logger) // the repository the service gives Baileys
		this.ev.on('lid-mapping.update', ({ lid, pn }) => void this.#signal.lidMapping.storeLIDPNMappings([{ lid, pn }]).catch((error: unknown) => this.logger.warn({ lid, pn, error }, 'Failed to store LID-PN mapping'))) // `Socket/chats.js` about 1129-1136: each mapping event is stored on its own
		this.ev.on('creds.update', (update: Partial<AuthenticationCreds>) => Object.assign(creds, update)) // registered inside makeWASocket, before any caller
		this.ev.on('connection.update', ({ receivedPendingNotifications }) => {
			if (!receivedPendingNotifications || this.#sync !== 'connecting') return
			this.#sync = 'awaiting'
			this.ev.buffer() // `Socket/chats.js` about 1067-1112. Registered before the connection's own listener, as Baileys' is
			if ((creds.accountSyncCounter ?? 0) > 0) {
				this.#sync = 'online' // a reconnection: the server pushes no history
				setTimeout(() => this.ev.flush(), 0)
				return
			}
			this.#awaiting = setTimeout(() => {
				if (this.#sync !== 'awaiting') return
				this.#sync = 'online'
				this.ev.flush()
				this.ev.emit('creds.update', { accountSyncCounter: 1 }) // Baileys' 20 s wait ran out with no notification
			}, 20_000)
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

	get user(): { id: string } | undefined {
		return this.creds.me ? { id: this.creds.me.id } : undefined
	}

	/**
	 * Baileys' `sendMessage` for a text (`Socket/messages-send.js` about 1020-1140): the frames go out through `relayMessage`, and then, because
	 * `emitOwnEvents` is on, the sent message is emitted as `messages.upsert` of type `append` with status PENDING through a buffered function. A
	 * call that fails before the frame is Baileys' `Connection Closed`; one that fails after it has written the frame whatever it throws.
	 */
	async sendMessage(jid: string, content: { text: string }, { messageId }: { messageId: string }): Promise<unknown> {
		const call = { jid, text: content.text, messageId }
		this.sendAttempts.push(call)
		this.calls.push('sendMessage')
		await this.sendHold
		const failure = this.sendFailures.shift()
		if (this.#closed || failure === 'before') throw boom(DisconnectReason.connectionClosed, 'Connection Closed')
		frames.written++
		if (!this.sent.some((each) => each.messageId === messageId)) this.sent.push(call)
		if (failure === 'after') throw boom(DisconnectReason.timedOut, 'Timed Out')
		const message: WAMessage = { key: { remoteJid: jid, fromMe: true, id: messageId }, message: { conversation: content.text }, messageTimestamp: Math.floor(Date.now() / 1000), status: proto.WebMessageInfo.Status.PENDING }
		if (this.echoSent) process.nextTick(() => void this.ev.createBufferedFunction(async () => void this.ev.emit('messages.upsert', { messages: [message], type: 'append' }))())
		return message
	}

	get closed(): boolean {
		return this.#closed
	}

	end(error: Error | undefined): void {
		if (this.#closed) return
		this.#closed = true
		this.calls.push('end')
		clearTimeout(this.#awaiting) // Baileys' socket end handler (`Socket/chats.js` about 1137-1141)
		clearTimeout(this.#paused) // and its `connection.update` close (about 1056-1059)
		this.#signal.close?.() // `Socket/socket.js` about 484
		this.ws.removeAllListeners('close') // so a query in flight is not rejected by the close that follows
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

	#tag = 0

	generateMessageTag(): string {
		return `fake.${++this.#tag}`
	}

	/**
	 * Baileys' `query`: `waitForMessage` for the id, then `sendNode`. The wait ends at the answer, a close or an error of the WebSocket, or the
	 * timeout; a timeout of 0 sets no timer, as `promiseTimeout` does. A send that rejects rejects the query and leaves the wait registered.
	 */
	query(node: BinaryNode, timeoutMs = 60_000): Promise<BinaryNode | undefined> {
		node.attrs.id ??= this.generateMessageTag()
		const id = node.attrs.id
		if (node.attrs.xmlns === 'w:g2') {
			this.calls.push('groups')
			this.groupQueries.push(id)
		}
		const answer = this.#waitForMessage(id, timeoutMs)
		return new Promise((resolve, reject) => {
			answer.then(resolve, reject)
			this.sendNode(node).catch(reject)
		})
	}

	/** Baileys' `resyncAppState`, as the class comment says. A query answered empty, as a socket's end answers it, finds no collection, and the next query fails on the closed socket. */
	resyncAppState(collections: readonly WAPatchName[], isInitialSync: boolean): Promise<void> {
		return this.ev.createBufferedFunction(async () => {
			this.calls.push('appState')
			if (isInitialSync && collections.length === ALL_WA_PATCH_NAMES.length) this.fullResyncs++
			const id = this.generateMessageTag()
			const asked = this.query({ tag: 'iq', attrs: { id, to: 's.whatsapp.net', xmlns: 'w:sync:app:state', type: 'set' }, content: [{ tag: 'sync', attrs: {}, content: collections.map((name) => ({ tag: 'collection', attrs: { name, version: '0', return_snapshot: 'true' } })) }] })
			void this.appStateGate.then(() => this.ws.emit(`TAG:${id}`, { tag: 'iq', attrs: { id, type: 'result' } }))
			if ((await asked) === undefined) throw boom(DisconnectReason.connectionClosed, 'Connection Closed')
			if (!this.creds.myAppStateKeyId) return // every collection parked on the missing key
			await this.#keys.set({ 'app-state-sync-version': Object.fromEntries(collections.filter((name) => !this.parked.includes(name)).map((name) => [name, { version: 1, hash: Buffer.alloc(128), indexValueMap: {} }])) })
			for (const mutation of this.appStateMutations) processSyncAction(mutation, this.ev, this.creds.me ?? { id: '' }, isInitialSync ? { accountSettings: this.creds.accountSettings } : undefined)
		})()
	}

	/** The phone shares its app-state key, which `processMessage` stores and announces (`Utils/process-message.js` about 285-292). */
	shareAppStateKey(): void {
		this.ev.emit('creds.update', { myAppStateKeyId: 'AAAAAA==' })
	}

	/** Baileys' `sendNode`, which throws `Connection Closed` when the WebSocket is not open. WhatsApp answers an `offline_batch` request with the next batch of the queue. */
	sendNode: (node: BinaryNode) => Promise<void> = async (node) => this.#answerBatch(node)

	/** WhatsApp holds these stanzas for the device: it announces them, and Baileys asks for the first batch (`Socket/socket.js` about 805-812). */
	offlineQueue(messages: readonly WAMessage[]): Promise<void> {
		this.#queue = [...messages]
		this.#queueTotal = messages.length
		this.ib({ tag: 'offline_preview', attrs: { count: String(messages.length), message: String(messages.length), receipt: '0', notification: '0', appdata: '0', call: '0', status: '0' } })
		return this.#answerBatch({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: '100' } }] })
	}

	get queueLeft(): number {
		return this.#queue.length
	}

	async #answerBatch(node: BinaryNode): Promise<void> {
		const child = Array.isArray(node.content) ? node.content[0] : undefined
		if (node.tag !== 'ib' || child?.tag !== 'offline_batch') return
		const count = Number(child.attrs.count)
		this.batchRequests.push(count)
		await Promise.resolve() // the answer comes after the request
		if (this.#closed || this.#queueTotal === 0) return
		const batch = this.#queue.splice(0, count)
		await Promise.all(batch.map((message) => {
			this.ws.emit('frame', { tag: 'message', attrs: { id: message.key.id ?? '', offline: '1' } })
			return this.receive(message)
		}))
		if (this.#queue.length === 0) {
			this.queueSent(this.#queueTotal)
			this.#queueTotal = 0
		}
	}

	#waitForMessage(id: string, timeoutMs: number): Promise<BinaryNode | undefined> {
		return new Promise((resolve, reject) => {
			const done = () => {
				clearTimeout(timer)
				this.ws.off(`TAG:${id}`, onAnswer)
				this.ws.off('close', onClose)
				this.ws.off('error', onClose)
			}
			const onAnswer = (answer: BinaryNode | undefined) => {
				done()
				resolve(Promise.resolve(answer).then((frame) => (frame && assertNodeErrorFree(frame), frame))) // Baileys' `query` throws for an error answer
			}
			const onClose = () => {
				done()
				reject(boom(DisconnectReason.connectionClosed, 'Connection Closed'))
			}
			const timer = timeoutMs
				? setTimeout(() => {
						done()
						reject(boom(DisconnectReason.timedOut, 'Timed Out'))
					}, timeoutMs)
				: undefined
			this.ws.on(`TAG:${id}`, onAnswer)
			this.ws.on('close', onClose)
			this.ws.on('error', onClose)
		})
	}

	/** WhatsApp answers a group query with these groups, as the frames of a real answer; the last query sent unless another id is named. */
	answerGroups(groups: readonly GroupMetadata[], id = this.groupQueries.at(-1)): void {
		this.ws.emit(`TAG:${id}`, { tag: 'iq', attrs: { id: id ?? '', type: 'result' }, content: [{ tag: 'groups', attrs: {}, content: groups.map(groupNode) }] })
	}

	/** WhatsApp refuses the last group query sent. */
	refuseGroups(message = 'forbidden', code = '403'): void {
		const id = this.groupQueries.at(-1) ?? ''
		this.ws.emit(`TAG:${id}`, { tag: 'iq', attrs: { id, type: 'error' }, content: [{ tag: 'error', attrs: { code, text: message } }] })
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

	/** WhatsApp closes the WebSocket: the close reaches every listener, a query in flight included, and Baileys' own then ends the socket. */
	close(statusCode: number, message = 'closed by WhatsApp'): void {
		this.ws.emit('close', statusCode, message)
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

	/**
	 * A history chunk as `upsertMessage` handles the notification (`Socket/chats.js` about 917-1030), inside a buffered function and after the chunk
	 * before it: the notification, the status events, then at once the app-state sync the first one starts (`appStateGate`), which ends with a flush
	 * and the counter, and the set once the chunk's `download` resolves. A download that rejects is a chunk Baileys logs and drops. A type
	 * `shouldSyncHistory` refuses gets no status, no app-state sync and no set, and as the first notification after the flag it sends the socket
	 * online with no counter. A notification that is not our own still moves the state and emits the status, and `processMessage` emits no set for it.
	 */
	history(syncType: proto.HistorySync.HistorySyncType, { progress = 100, download = Promise.resolve(), fromMe = true, ...set }: HistoryChunk = {}): Promise<void> {
		const id = `HISTORY-${++this.#chunks}`
		const chunk = this.ev.createBufferedFunction(async () => {
			const historySyncNotification = { syncType: proto.Message.HistorySyncType[proto.HistorySync.HistorySyncType[syncType] as keyof typeof proto.Message.HistorySyncType], progress }
			this.ev.emit('messages.upsert', { messages: [{ key: { remoteJid: fromMe ? this.creds.me?.id : 'stranger@s.whatsapp.net', fromMe, id }, message: { protocolMessage: { type: HISTORY_SYNC_NOTIFICATION, historySyncNotification } } }], type: 'notify' })
			const processed = shouldSyncHistory(historySyncNotification)
			if (!processed) {
				if (this.#sync === 'awaiting') {
					clearTimeout(this.#awaiting)
					this.#sync = 'online'
					this.ev.flush()
				}
				return
			}
			if (syncType === INITIAL_BOOTSTRAP && !this.#done.bootstrap) {
				this.#done.bootstrap = true
				this.ev.emit('messaging-history.status', { syncType, status: 'complete', explicit: true })
			}
			if (syncType === RECENT && !this.#done.recent) {
				if (progress === 100) {
					this.#done.recent = true
					clearTimeout(this.#paused)
					this.ev.emit('messaging-history.status', { syncType, status: 'complete', explicit: true })
				} else {
					clearTimeout(this.#paused)
					this.#paused = setTimeout(() => {
						this.#done.recent = true
						this.ev.emit('messaging-history.status', { syncType: RECENT, status: 'paused', explicit: false })
					}, 120_000)
				}
			}
			if (this.#sync === 'awaiting') {
				clearTimeout(this.#awaiting)
				this.#sync = 'syncing'
			}
			const appStateSync = async () => {
				if (this.#sync !== 'syncing') return
				await this.resyncAppState(ALL_WA_PATCH_NAMES, true)
				this.#sync = 'online'
				this.ev.flush()
				this.ev.emit('creds.update', { accountSyncCounter: (this.creds.accountSyncCounter ?? 0) + 1 })
			}
			const processMessage = async () => {
				if (!fromMe) return // `processMessage` drops a self-only protocol message from anyone else
				if (syncType !== ON_DEMAND) this.ev.emit('creds.update', { processedHistoryMessages: [...(this.creds.processedHistoryMessages ?? []), { key: { id }, messageTimestamp: 0 }] })
				await download
				this.ev.emit('messaging-history.set', { chats: [], contacts: [], messages: [], ...set, syncType, progress, isLatest: syncType === RECENT && progress === 100 })
			}
			await Promise.all([appStateSync(), processMessage()])
		})
		const handled = this.#handling.then(chunk).catch(() => {}) // `handleMessage` logs the error and goes on with the next message
		this.#handling = handled
		return handled
	}

	/** An `ib` stanza with these children, as Baileys' frame decoder emits it: as a `frame` first, then to `CB:ib` after its own handlers. */
	ib(...children: BinaryNode[]): void {
		const node: BinaryNode = { tag: 'ib', attrs: { from: 's.whatsapp.net' }, content: children }
		this.ws.emit('frame', node)
		this.ws.emit('CB:ib', node)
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

/** A group as WhatsApp's answer carries it (`Socket/groups.js` about 272-345 reads it). */
const groupNode = (group: GroupMetadata): BinaryNode => ({
	tag: 'group',
	attrs: { id: group.id.split('@')[0] ?? '', subject: group.subject, ...(group.owner ? { creator: group.owner } : {}), ...(group.addressingMode ? { addressing_mode: group.addressingMode } : {}) },
	content: [
		...group.participants.map((p) => ({ tag: 'participant', attrs: { jid: p.id, ...(p.admin ? { type: p.admin } : {}), ...(p.phoneNumber ? { phone_number: p.phoneNumber } : {}), ...(p.lid ? { lid: p.lid } : {}) } })),
		...(group.desc ? [{ tag: 'description', attrs: { id: 'd1' }, content: [{ tag: 'body', attrs: {}, content: group.desc }] }] : []),
	],
})

export class FakeWhatsApp {
	readonly sockets: FakeSocket[] = []
	fetchVersion: (signal: AbortSignal) => Promise<void> = async () => {}

	readonly createSocket: CreateSocket = async ({ creds, keys }, signal) => {
		try {
			await this.fetchVersion(signal)
		} catch (err) {
			return { ok: false, stage: 'version', error: describeError(err) }
		}
		signal.throwIfAborted()
		const socket = new FakeSocket(creds, keys)
		this.sockets.push(socket)
		return { ok: true, socket, version: [2, 3000, 1], logged: socket.logged }
	}

	get last(): FakeSocket {
		const socket = this.sockets.at(-1)
		if (!socket) throw new Error('no socket was created')
		return socket
	}
}
