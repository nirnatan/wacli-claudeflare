import { DisconnectReason } from 'baileys'
import type { AuthenticationCreds, ConnectionState } from 'baileys'
import * as v from 'valibot'
import type { AuthStore } from './auth-store'
import { describeError, SessionError } from './errors'
import { endSocket } from './socket-options'
import type { CreateSocket, WaSocket } from './socket-options'

export const SETTLE_MS = 30_000

/** What opened a connection. Add a name when a new path opens one. */
export type ConnectName = 'pairing' | 'pairingRestart' | 'status' | 'logout' | 'handshake'

/** How WhatsApp closed a socket. `revoked` is a logout WhatsApp forced; `restartRequired` asks for the reconnect that follows a pairing. */
export type CloseReason = 'revoked' | 'restartRequired' | 'closed'

/** How an attempt ended: a close from WhatsApp, or one of the ways this service ends it. */
export type ConnectEnding = CloseReason | 'loggedOut' | 'unlinkFailed' | 'failed' | 'timeout' | 'cancelled'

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

interface Attempt {
	readonly controller: AbortController // aborted once the attempt ends, by any path, which also cancels the socket build
	readonly openedBy: ConnectName
	readonly startedAt: number
	readonly built: Deferred<void> // rejects when the socket cannot be built
	readonly opened: Deferred<boolean>
	socket?: WaSocket
	openMs?: number
	settleTimer?: ReturnType<typeof setTimeout>
	ended: boolean
}

export interface Deferred<T> {
	promise: Promise<T>
	resolve: (value: T) => void
	reject: (reason: unknown) => void
}

export function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void
	let reject!: (reason: unknown) => void
	const promise = new Promise<T>((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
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

export class Connection {
	readonly #auth: AuthStore
	readonly #createSocket: CreateSocket
	readonly #emit: (event: ConnectionEvent) => void
	#current: Attempt | undefined

	constructor(auth: AuthStore, createSocket: CreateSocket, emit: (event: ConnectionEvent) => void) {
		this.#auth = auth
		this.#createSocket = createSocket
		this.#emit = emit
	}

	open(creds: AuthenticationCreds, openedBy: ConnectName): Promise<void> {
		return this.#ensure(creds, openedBy).built.promise
	}

	async connect(creds: AuthenticationCreds, waitMs: number, openedBy: ConnectName): Promise<boolean> {
		const attempt = this.#ensure(creds, openedBy)
		const connected = await withTimeout(attempt.opened.promise, waitMs, false)
		if (!connected) this.#finish(attempt, 'timeout', `did not open within ${waitMs} ms`)
		return connected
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

	/** Ends the current attempt. A failure names why the session gave up on it; without one, the session simply no longer needs it. */
	end(failure?: SessionError): void {
		if (!this.#current) return
		if (!failure) return this.#finish(this.#current, 'cancelled', 'ended by the session')
		this.#finish(this.#current, failure.code === 'timeout' ? 'timeout' : 'failed', failure.message)
	}

	#ensure(creds: AuthenticationCreds, openedBy: ConnectName): Attempt {
		if (this.#current) return this.#current
		const attempt: Attempt = { controller: new AbortController(), openedBy, startedAt: Date.now(), built: deferred(), opened: deferred(), ended: false }
		attempt.built.promise.catch(() => {}) // a caller that waits for the open learns of a failed build from `opened`
		this.#current = attempt
		this.#build(creds, attempt).then(attempt.built.resolve, attempt.built.reject)
		return attempt
	}

	async #build(creds: AuthenticationCreds, attempt: Attempt): Promise<void> {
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
		const { socket } = created
		attempt.socket = socket
		socket.ev.on('creds.update', () => {
			if (!signal.aborted) this.#auth.saveCreds(creds) // Baileys has already merged the update into this shared `creds` object
		})
		socket.ev.on('connection.update', (update) => this.#onUpdate(attempt, socket, creds, update))
	}

	#onUpdate(attempt: Attempt, socket: WaSocket, creds: AuthenticationCreds, update: Partial<ConnectionState>): void {
		if (attempt.controller.signal.aborted) return
		if (update.qr) this.#emit({ type: 'qr', qr: update.qr, requestPairingCode: (phone) => socket.requestPairingCode(phone) })
		const jid = creds.me?.id
		if (update.isNewLogin && jid) this.#emit({ type: 'accepted', jid }) // Baileys saves the linked creds just before this update
		if (update.connection === 'open') {
			attempt.openMs = Date.now() - attempt.startedAt
			attempt.opened.resolve(true)
			attempt.settleTimer = setTimeout(() => this.#finish(attempt, 'cancelled', 'settle time passed'), SETTLE_MS)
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
	#finish(attempt: Attempt, ending: ConnectEnding, message: string): void {
		if (attempt.ended) return
		attempt.ended = true
		attempt.controller.abort()
		clearTimeout(attempt.settleTimer)
		attempt.opened.resolve(false)
		this.#current = undefined // an attempt stays current until it ends
		if (attempt.socket) endSocket(attempt.socket)
		const { openedBy, openMs, startedAt } = attempt
		this.#emit({ type: 'ended', openedBy, ending, ...(openMs === undefined ? {} : { openMs }), durationMs: Date.now() - startedAt, message })
	}
}
