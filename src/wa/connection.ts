import { DisconnectReason } from 'baileys'
import type { AuthenticationCreds, ConnectionState } from 'baileys'
import * as v from 'valibot'
import type { AuthStore } from './auth-store'
import { describeError, SessionError } from './errors'
import { endSocket } from './socket-options'
import type { CreateSocket, LoggerTally, WaSocket } from './socket-options'

export const SETTLE_MS = 30_000 // a connection nothing manages: the page's check, or a pairing connection the first sync did not take over

/** What opened a connection. Add a name when a new path opens one. `alarm` and `command` are a sync's triggers. */
export type ConnectName = 'pairing' | 'pairingRestart' | 'status' | 'logout' | 'handshake' | 'alarm' | 'command'

const FIRST_SYNC: ReadonlySet<ConnectName> = new Set(['pairing', 'pairingRestart'])

/**
 * Creds as this service keeps them. A pairing writes `firstSyncRetries` (`FIRST_SYNC_RETRIES`): how many more connections may still await the
 * history and Baileys' initial app-state sync if the first sync is cut before that sync sets `accountSyncCounter`. Creds without it were paired
 * before history was on. Baileys merges every `creds.update` into this object, so the field is saved with the rest and goes with them at a logout.
 */
export type ServiceCreds = AuthenticationCreds & { firstSyncRetries?: number }

export const FIRST_SYNC_RETRIES = 3 // a try is spent by each connection that starts with the counter at 0, whether or not WhatsApp sends history on it

/** How WhatsApp closed a socket. `revoked` is a logout WhatsApp forced; `restartRequired` asks for the reconnect that follows a pairing. */
export type CloseReason = 'revoked' | 'restartRequired' | 'closed'

/** How an attempt ended: a close from WhatsApp, or one of the ways this service ends it. A sync run that stops by its own rule ends it `cancelled`. */
export type ConnectEnding = CloseReason | 'loggedOut' | 'unlinkFailed' | 'failed' | 'timeout' | 'cancelled'

/** What stores what each socket receives: the sync's intake. The connection owns it from the build to the end of the socket. */
export interface SocketHooks {
	open(): void // the socket opened
	flag(): void // WhatsApp has sent the whole offline queue (`receivedPendingNotifications`); Baileys may still be processing it
	beforeEnd(): void // the socket is about to be ended, which destroys Baileys' event buffer without flushing it
}

export interface SocketContext {
	creds: AuthenticationCreds
	openedBy: ConnectName
	logged: LoggerTally // what Baileys' logger wrote for this socket
}

/** Called once for every socket, right after it is built and before anything else can happen to it. */
export type AttachSocket<H extends SocketHooks> = (socket: WaSocket, context: SocketContext) => H

export interface ConnectionEnded {
	type: 'ended'
	openedBy: ConnectName
	ending: ConnectEnding
	openMs?: number // absent when it never opened
	durationMs: number // the attempt's whole life, which is what keeps the object billed
	message: string
}

export type ConnectionEvent =
	| { type: 'qr'; qr: string; requestPairingCode: (phone: string) => Promise<string> } // answered by the socket that emitted the qr
	| { type: 'accepted'; jid: string }
	| { type: 'open' }
	| { type: 'close'; reason: CloseReason; message: string }
	| ConnectionEnded

interface Attempt<H> {
	readonly controller: AbortController // aborted once the attempt ends, by any path, which also cancels the socket build
	readonly openedBy: ConnectName
	readonly startedAt: number
	readonly built: PromiseWithResolvers<void> // rejects when the socket cannot be built
	readonly opened: PromiseWithResolvers<boolean>
	socket?: WaSocket
	intake?: H
	openMs?: number
	settleTimer?: ReturnType<typeof setTimeout>
	managed: boolean // a sync run decides when it ends, so no settle timer
	ended: boolean
}

export async function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: T): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([promise, new Promise<T>((resolve) => (timer = setTimeout(() => resolve(onTimeout), ms)))])
	} finally {
		clearTimeout(timer)
	}
}

const boomShape = v.object({ output: v.object({ statusCode: v.enum(DisconnectReason) }) })

function closeReason(error: unknown): CloseReason {
	const parsed = v.safeParse(boomShape, error)
	if (!parsed.success) return 'closed'
	if (parsed.output.output.statusCode === DisconnectReason.loggedOut) return 'revoked' // this service's own logout ignores its close
	if (parsed.output.output.statusCode === DisconnectReason.restartRequired) return 'restartRequired'
	return 'closed'
}

export class Connection<H extends SocketHooks> {
	readonly #auth: AuthStore
	readonly #createSocket: CreateSocket
	readonly #emit: (event: ConnectionEvent) => void
	readonly #attach: AttachSocket<H>
	#current: Attempt<H> | undefined

	constructor(auth: AuthStore, createSocket: CreateSocket, emit: (event: ConnectionEvent) => void, attach: AttachSocket<H>) {
		this.#auth = auth
		this.#createSocket = createSocket
		this.#emit = emit
		this.#attach = attach
	}

	open(creds: ServiceCreds, openedBy: ConnectName): Promise<void> {
		return this.#ensure(creds, openedBy).built.promise
	}

	/**
	 * Opens an attempt, or joins the one in flight, and resolves its intake once it is open, or `undefined` when it did not open. `managed` hands the
	 * end of it to the caller: a sync run closes it when its rule says so, so no settle timer runs.
	 */
	async connect(creds: AuthenticationCreds, waitMs: number, openedBy: ConnectName, managed: boolean): Promise<H | undefined> {
		const attempt = this.#ensure(creds, openedBy)
		if (managed) {
			attempt.managed = true
			clearTimeout(attempt.settleTimer)
			attempt.settleTimer = undefined
		}
		const connected = await withTimeout(attempt.opened.promise, waitMs, false)
		if (!connected) this.#finish(attempt, 'timeout', `did not open within ${waitMs} ms`)
		return connected ? attempt.intake : undefined
	}

	async logout(waitMs: number): Promise<boolean> {
		const attempt = this.#current
		const socket = attempt?.socket
		if (!attempt || !socket || attempt.controller.signal.aborted) return false
		attempt.controller.abort() // the loggedOut close that follows is this call's own
		const failure = await withTimeout(
			socket.logout().then(
				() => undefined,
				(err: unknown) => describeError(err),
			),
			waitMs,
			`no answer within ${waitMs} ms`,
		)
		if (failure === undefined) this.#finish(attempt, 'loggedOut', 'unlink request sent')
		else this.#finish(attempt, 'unlinkFailed', `could not send the unlink request: ${failure}`)
		return failure === undefined
	}

	/** Ends the attempt that `intake` belongs to, if it is still the current one. A sync run ends its connection this way. */
	conclude(intake: H, message: string): void {
		if (this.#current?.intake === intake) this.#finish(this.#current, 'cancelled', message)
	}

	/** Ends the current attempt. A failure names why the session gave up on it; without one, the session simply no longer needs it. */
	end(failure?: SessionError): void {
		if (!this.#current) return
		if (!failure) return this.#finish(this.#current, 'cancelled', 'ended by the session')
		this.#finish(this.#current, failure.code === 'timeout' ? 'timeout' : 'failed', failure.message)
	}

	/**
	 * At counter 0 Baileys awaits history, and the first chunk starts its initial app-state sync, `resyncAppState(ALL_WA_PATCH_NAMES, true)`
	 * (`Socket/chats.js` about 975-1004). That is the retry a cut first sync needs, so it is left at 0 while the pairing's tries last. An account
	 * paired before history was on, or out of tries, takes the reconnection path instead: the next `creds.update` saves the counter, as Baileys would after a first sync.
	 */
	#retryOrSkipFirstSync(creds: ServiceCreds): void {
		const left = creds.firstSyncRetries ?? 0
		if (left === 0) {
			creds.accountSyncCounter = 1
			return
		}
		creds.firstSyncRetries = left - 1
		this.#auth.saveCreds(creds) // now: a run that ends before any `creds.update` still spends its try
	}

	#ensure(creds: ServiceCreds, openedBy: ConnectName): Attempt<H> {
		if (this.#current) return this.#current
		if (!FIRST_SYNC.has(openedBy) && !creds.accountSyncCounter) this.#retryOrSkipFirstSync(creds)
		const attempt: Attempt<H> = { controller: new AbortController(), openedBy, startedAt: Date.now(), built: Promise.withResolvers(), opened: Promise.withResolvers(), managed: false, ended: false }
		attempt.built.promise.catch(() => {}) // a caller that waits for the open learns of a failed build from `opened`
		this.#current = attempt
		this.#build(creds, attempt).then(attempt.built.resolve, attempt.built.reject)
		return attempt
	}

	async #build(creds: AuthenticationCreds, attempt: Attempt<H>): Promise<void> {
		const { signal } = attempt.controller
		const created = await this.#createSocket({ creds, keys: this.#auth.keys }, signal).catch((err: unknown) => {
			this.#finish(attempt, 'failed', describeError(err))
			throw err
		})
		if (signal.aborted) {
			if (created.ok) endSocket(created.socket)
			throw new SessionError('conflict', 'the session changed while connecting')
		}
		if (!created.ok) {
			const what = created.stage === 'version' ? 'fetch the WhatsApp Web version' : 'create the socket'
			const error = new SessionError('upstream', `could not ${what}: ${created.error}`)
			this.#finish(attempt, 'failed', error.message)
			throw error
		}
		const { socket, logged } = created
		attempt.socket = socket
		try {
			attempt.intake = this.#attach(socket, { creds, openedBy: attempt.openedBy, logged }) // before anything else can happen to the socket: a connection that receives must store
		} catch (err) {
			this.#finish(attempt, 'failed', `could not attach to the socket: ${describeError(err)}`)
			throw err
		}
		socket.ev.on('creds.update', () => {
			if (!signal.aborted) this.#auth.saveCreds(creds) // Baileys has already merged the update into this shared `creds` object
		})
		socket.ev.on('connection.update', (update) => this.#onUpdate(attempt, socket, creds, update))
	}

	#onUpdate(attempt: Attempt<H>, socket: WaSocket, creds: AuthenticationCreds, update: Partial<ConnectionState>): void {
		if (attempt.controller.signal.aborted) return
		if (update.receivedPendingNotifications) attempt.intake?.flag()
		if (update.qr) this.#emit({ type: 'qr', qr: update.qr, requestPairingCode: (phone) => socket.requestPairingCode(phone) })
		const jid = creds.me?.id
		if (update.isNewLogin && jid) this.#emit({ type: 'accepted', jid }) // Baileys saves the linked creds just before this update
		if (update.connection === 'open') {
			attempt.openMs = Date.now() - attempt.startedAt
			attempt.intake?.open()
			attempt.opened.resolve(true)
			if (!attempt.managed) attempt.settleTimer = setTimeout(() => this.#finish(attempt, 'cancelled', 'settle time passed'), SETTLE_MS)
			this.#emit({ type: 'open' })
		} else if (update.connection === 'close') {
			const error = update.lastDisconnect?.error
			const reason = closeReason(error)
			const message = describeError(error ?? 'connection closed')
			this.#finish(attempt, reason, message)
			this.#emit({ type: 'close', reason, message })
		}
	}

	/** The one place an attempt ends. Only the first call counts. */
	#finish(attempt: Attempt<H>, ending: ConnectEnding, message: string): void {
		if (attempt.ended) return
		attempt.ended = true
		attempt.controller.abort()
		clearTimeout(attempt.settleTimer)
		attempt.opened.resolve(false)
		this.#current = undefined // an attempt stays current until it ends
		try {
			attempt.intake?.beforeEnd() // a close from WhatsApp emits its update before Baileys destroys the buffer, so what it holds can still be stored
		} catch {} // the end goes on whatever the hook did
		if (attempt.socket) endSocket(attempt.socket)
		const { openedBy, openMs, startedAt } = attempt
		this.#emit({ type: 'ended', openedBy, ending, ...(openMs === undefined ? {} : { openMs }), durationMs: Date.now() - startedAt, message })
	}
}
