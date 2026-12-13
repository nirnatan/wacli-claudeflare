import { DisconnectReason } from 'baileys'
import type { AuthenticationCreds, ConnectionState } from 'baileys'
import * as v from 'valibot'
import type { AuthStore } from './auth-store'
import { describeError, SessionError } from './errors'
import type { CreateSocket, WaSocket } from './socket-options'

export const SETTLE_MS = 30_000

export type CloseReason = 'loggedOut' | 'restartRequired' | 'other'

export type ConnectionEvent =
	| { type: 'qr'; qr: string }
	| { type: 'accepted'; jid: string }
	| { type: 'open' }
	| { type: 'close'; reason: CloseReason; message: string }

type EndIntent = 'cancel' | 'settle' | 'logout' | 'closed'

interface Attempt {
	readonly socket: WaSocket
	readonly opened: Deferred<boolean>
	endedBy?: EndIntent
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

async function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: T): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([promise, new Promise<T>((resolve) => (timer = setTimeout(() => resolve(onTimeout), ms)))])
	} finally {
		clearTimeout(timer)
	}
}

const boomShape = v.object({ output: v.object({ statusCode: v.number() }) })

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
	#current: Attempt | undefined
	#opening: Promise<Attempt> | undefined
	#generation = 0 // bumped by end(), so a socket that finishes opening afterwards is discarded

	constructor(auth: AuthStore, createSocket: CreateSocket, emit: (event: ConnectionEvent) => void) {
		this.#auth = auth
		this.#createSocket = createSocket
		this.#emit = emit
	}

	async open(creds: AuthenticationCreds): Promise<void> {
		await this.#ensure(creds)
	}

	async connect(creds: AuthenticationCreds, waitMs: number): Promise<boolean> {
		const opened = this.#ensure(creds).then(
			(attempt) => attempt.opened.promise,
			() => false,
		)
		const connected = await withTimeout(opened, waitMs, false)
		if (!connected) this.end()
		return connected
	}

	requestPairingCode(phone: string): Promise<string> {
		const attempt = this.#current
		if (!attempt) return Promise.reject(new SessionError('conflict', 'no open socket to request a pairing code on'))
		return attempt.socket.requestPairingCode(phone)
	}

	async logout(waitMs: number): Promise<boolean> {
		const attempt = this.#current
		if (!attempt || attempt.endedBy) return false
		attempt.endedBy = 'logout' // the loggedOut close that follows is this call's own
		const confirmed = await withTimeout(
			attempt.socket.logout().then(
				() => true,
				() => false,
			),
			waitMs,
			false,
		)
		this.#finish(attempt, 'logout')
		return confirmed
	}

	end(): void {
		this.#generation++
		this.#opening = undefined
		if (this.#current) this.#finish(this.#current, 'cancel')
	}

	#ensure(creds: AuthenticationCreds): Promise<Attempt> {
		if (this.#current) return Promise.resolve(this.#current)
		if (!this.#opening) {
			const opening = this.#open(creds).finally(() => {
				if (this.#opening === opening) this.#opening = undefined
			})
			this.#opening = opening
		}
		return this.#opening
	}

	async #open(creds: AuthenticationCreds): Promise<Attempt> {
		const generation = this.#generation
		const created = await this.#createSocket({ creds, keys: this.#auth.keys })
		if (!created.ok) {
			const what = created.stage === 'version' ? 'fetch the WhatsApp Web version' : 'create the socket'
			throw new SessionError('upstream', `could not ${what}: ${created.error}`)
		}
		const { socket } = created
		if (generation !== this.#generation) {
			socket.end(undefined)
			throw new SessionError('conflict', 'the session changed while connecting')
		}
		const attempt: Attempt = { socket, opened: deferred() }
		this.#current = attempt
		socket.ev.on('creds.update', () => {
			if (!attempt.endedBy) this.#auth.saveCreds(creds) // Baileys has already merged the update into this shared `creds` object
		})
		socket.ev.on('connection.update', (update) => this.#onUpdate(attempt, creds, update))
		return attempt
	}

	#onUpdate(attempt: Attempt, creds: AuthenticationCreds, update: Partial<ConnectionState>): void {
		if (attempt.endedBy) return
		if (update.qr) this.#emit({ type: 'qr', qr: update.qr })
		const jid = creds.me?.id
		if (update.isNewLogin && jid) this.#emit({ type: 'accepted', jid }) // Baileys saves the linked creds just before this update
		if (update.connection === 'open') {
			attempt.opened.resolve(true)
			attempt.settleTimer = setTimeout(() => this.#finish(attempt, 'settle'), SETTLE_MS)
			this.#emit({ type: 'open' })
		} else if (update.connection === 'close') {
			const error = update.lastDisconnect?.error
			this.#finish(attempt, 'closed')
			this.#emit({ type: 'close', reason: closeReason(error), message: describeError(error ?? 'connection closed') })
		}
	}

	#finish(attempt: Attempt, by: EndIntent): void {
		attempt.endedBy ??= by
		clearTimeout(attempt.settleTimer)
		attempt.opened.resolve(false)
		if (this.#current === attempt) this.#current = undefined
		try {
			attempt.socket.end(undefined)
		} catch {
			// socket already torn down
		}
	}
}
