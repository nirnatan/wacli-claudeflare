import { DisconnectReason } from 'baileys'
import type { AuthenticationCreds, ConnectionState } from 'baileys'
import * as v from 'valibot'
import { logConnect } from '../log'
import type { ConnectEnding, ConnectName } from '../log'
import type { AuthStore } from './auth-store'
import { describeError, SessionError } from './errors'
import { endSocket } from './socket-options'
import type { CreateSocket, WaSocket } from './socket-options'

export const SETTLE_MS = 30_000

export type CloseReason = 'loggedOut' | 'restartRequired' | 'other'

export type ConnectionEvent =
	| { type: 'qr'; qr: string; requestPairingCode: (phone: string) => Promise<string> } // answered by the socket that emitted the qr
	| { type: 'accepted'; jid: string }
	| { type: 'open' }
	| { type: 'close'; reason: CloseReason; message: string }

interface Opening {
	readonly controller: AbortController // aborted by end(), which cancels the version fetch and the socket build
	readonly attempt: Promise<Attempt>
}

interface Attempt {
	readonly controller: AbortController // aborted once the attempt ends, by any path
	readonly socket: WaSocket
	readonly opened: Deferred<boolean>
	readonly name: ConnectName
	readonly startedAt: number
	openedAfterMs?: number
	reported: boolean
	settleTimer?: ReturnType<typeof setTimeout>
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
	if (!parsed.success) return 'other'
	if (parsed.output.output.statusCode === DisconnectReason.loggedOut) return 'loggedOut'
	if (parsed.output.output.statusCode === DisconnectReason.restartRequired) return 'restartRequired'
	return 'other'
}

export class Connection {
	readonly #auth: AuthStore
	readonly #createSocket: CreateSocket
	readonly #emit: (event: ConnectionEvent) => void
	readonly #account: string
	#current: Attempt | undefined
	#opening: Opening | undefined

	constructor(auth: AuthStore, createSocket: CreateSocket, emit: (event: ConnectionEvent) => void, account: string) {
		this.#account = account
		this.#auth = auth
		this.#createSocket = createSocket
		this.#emit = emit
	}

	async open(creds: AuthenticationCreds, name: ConnectName): Promise<void> {
		await this.#ensure(creds, name)
	}

	async connect(creds: AuthenticationCreds, waitMs: number, name: ConnectName): Promise<boolean> {
		const opened = this.#ensure(creds, name).then(
			(attempt) => attempt.opened.promise,
			() => false,
		)
		const connected = await withTimeout(opened, waitMs, false)
		if (!connected) this.end()
		return connected
	}

	async logout(waitMs: number): Promise<boolean> {
		const attempt = this.#current
		if (!attempt || attempt.controller.signal.aborted) return false
		attempt.controller.abort() // the loggedOut close that follows is this call's own
		const sent = await withTimeout(
			attempt.socket.logout().then(
				() => true,
				() => false,
			),
			waitMs,
			false,
		)
		this.#finish(attempt, 'loggedOut')
		return sent
	}

	end(): void {
		this.#opening?.controller.abort(new SessionError('conflict', 'the session changed while connecting'))
		this.#opening = undefined
		if (this.#current) this.#finish(this.#current, 'cancelled')
	}

	#ensure(creds: AuthenticationCreds, name: ConnectName): Promise<Attempt> {
		if (this.#current) return Promise.resolve(this.#current)
		if (!this.#opening) {
			const controller = new AbortController()
			const opening: Opening = {
				controller,
				attempt: this.#open(creds, controller, name).finally(() => {
					if (this.#opening === opening) this.#opening = undefined
				}),
			}
			this.#opening = opening
		}
		return this.#opening.attempt
	}

	async #open(creds: AuthenticationCreds, controller: AbortController, name: ConnectName): Promise<Attempt> {
		const { signal } = controller
		const startedAt = Date.now()
		const { socket } = await this.#create(creds, signal).catch((err: unknown) => {
			logConnect({ account: this.#account, name, ending: signal.aborted ? 'cancelled' : 'failed', opened: false, durationMs: Date.now() - startedAt, message: describeError(err) })
			throw err
		})
		const attempt: Attempt = { controller, socket, opened: deferred(), name, startedAt, reported: false }
		this.#current = attempt
		socket.ev.on('creds.update', () => {
			if (!signal.aborted) this.#auth.saveCreds(creds) // Baileys has already merged the update into this shared `creds` object
		})
		socket.ev.on('connection.update', (update) => this.#onUpdate(attempt, creds, update))
		return attempt
	}

	async #create(creds: AuthenticationCreds, signal: AbortSignal): Promise<{ socket: WaSocket }> {
		const created = await this.#createSocket({ creds, keys: this.#auth.keys }, signal)
		if (signal.aborted) {
			if (created.ok) endSocket(created.socket)
			throw signal.reason
		}
		if (!created.ok) {
			const what = created.stage === 'version' ? 'fetch the WhatsApp Web version' : 'create the socket'
			throw new SessionError('upstream', `could not ${what}: ${created.error}`)
		}
		return created
	}

	#onUpdate(attempt: Attempt, creds: AuthenticationCreds, update: Partial<ConnectionState>): void {
		if (attempt.controller.signal.aborted) return
		if (update.qr) this.#emit({ type: 'qr', qr: update.qr, requestPairingCode: (phone) => attempt.socket.requestPairingCode(phone) })
		const jid = creds.me?.id
		if (update.isNewLogin && jid) this.#emit({ type: 'accepted', jid }) // Baileys saves the linked creds just before this update
		if (update.connection === 'open') {
			attempt.openedAfterMs = Date.now() - attempt.startedAt
			attempt.opened.resolve(true)
			attempt.settleTimer = setTimeout(() => this.#finish(attempt, 'cancelled'), SETTLE_MS)
			this.#emit({ type: 'open' })
		} else if (update.connection === 'close') {
			const error = update.lastDisconnect?.error
			const reason = closeReason(error)
			const message = describeError(error ?? 'connection closed')
			this.#finish(attempt, reason === 'other' ? 'closed' : reason, message)
			this.#emit({ type: 'close', reason, message })
		}
	}

	#finish(attempt: Attempt, ending: ConnectEnding, message?: string): void {
		if (!attempt.reported) {
			attempt.reported = true
			const { openedAfterMs } = attempt
			logConnect({ account: this.#account, name: attempt.name, ending, opened: openedAfterMs !== undefined, durationMs: openedAfterMs ?? Date.now() - attempt.startedAt, message })
		}
		attempt.controller.abort()
		clearTimeout(attempt.settleTimer)
		attempt.opened.resolve(false)
		if (this.#current === attempt) this.#current = undefined
		endSocket(attempt.socket)
	}
}
