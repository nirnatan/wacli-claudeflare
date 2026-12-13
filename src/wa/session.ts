import makeWASocket, { DisconnectReason, initAuthCreds } from 'baileys'
import type { AuthenticationCreds, ConnectionState, WASocket } from 'baileys'
import type { AuthStore } from './auth-store'
import { transition } from './session-state'
import type { SessionEvent, SessionState } from './session-state'
import { describeError, SessionError } from './errors'
import { fetchWaVersion, silentLogger } from './socket-options'

export const PAIRING_DEADLINE_MS = 3 * 60_000
export const SETTLE_MS = 30_000
export const CONNECT_WAIT_MS = 20_000
const FIRST_PAIRING_DATA_WAIT_MS = 30_000
const REMOTE_LOGOUT_WAIT_MS = 10_000

export type StartInput = { method: 'qr' } | { method: 'code'; phone: string }
export type StartResult = { method: 'qr'; qr: string } | { method: 'code'; code: string }
export interface StatusResult {
	state: SessionState
	qr?: string
	connected?: boolean
}

interface Deferred<T> {
	promise: Promise<T>
	resolve: (value: T) => void
	reject: (reason: unknown) => void
}

function deferred<T>(): Deferred<T> {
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

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

function disconnectCode(error: unknown): number | undefined {
	if (!isRecord(error) || !isRecord(error.output)) return undefined
	return typeof error.output.statusCode === 'number' ? error.output.statusCode : undefined
}

interface Attempt {
	readonly socket: WASocket
	readonly creds: AuthenticationCreds
	readonly opened: Deferred<boolean>
	ended: boolean
	settleTimer?: ReturnType<typeof setTimeout>
}

interface Pairing {
	readonly method: 'qr' | 'code'
	readonly phone?: string
	readonly ready: Deferred<StartResult>
	readonly timers: ReturnType<typeof setTimeout>[]
	restarted: boolean
	codeRequested: boolean
	result?: StartResult
}

export class Session {
	readonly #auth: AuthStore
	#state: SessionState
	#current: Attempt | undefined
	#opening: Promise<Attempt> | undefined
	#pairing: Pairing | undefined
	#qr: string | undefined

	constructor(auth: AuthStore) {
		this.#auth = auth
		this.#state = auth.loadState()
		// A stored pairing state without a live socket means the object restarted mid-pairing.
		if (this.#state.kind === 'pairing') this.#abandonPairing('interrupted by a restart')
	}

	get state(): SessionState {
		return this.#state
	}

	async start(input: StartInput): Promise<StartResult> {
		if (this.#state.kind === 'paired') throw new SessionError('conflict', 'already paired; run auth.logout first')
		if (this.#state.kind === 'revoked') throw new SessionError('conflict', 'session was revoked; run auth.logout first')

		const live = this.#pairing
		if (live) {
			const phone = input.method === 'code' ? input.phone : undefined
			if (live.method !== input.method || live.phone !== phone) {
				throw new SessionError('conflict', 'a pairing attempt with different parameters is already in progress')
			}
			if (live.method === 'qr' && this.#qr) return { method: 'qr', qr: this.#qr }
			return live.result ?? live.ready.promise
		}

		const pairing: Pairing = {
			method: input.method,
			phone: input.method === 'code' ? input.phone : undefined,
			ready: deferred(),
			timers: [],
			restarted: false,
			codeRequested: false,
		}
		pairing.ready.promise.catch(() => {})
		pairing.timers.push(
			setTimeout(() => this.#failPairing(new SessionError('timeout', 'pairing timed out')), PAIRING_DEADLINE_MS),
			setTimeout(
				() => {
					if (!pairing.result) this.#failPairing(new SessionError('timeout', 'WhatsApp did not offer a way to pair in time'))
				},
				FIRST_PAIRING_DATA_WAIT_MS,
			),
		)
		this.#pairing = pairing
		this.#apply({ type: 'pairing_started', method: input.method, at: Date.now() })
		void this.#ensureAttempt('pairing').catch((err: unknown) => {
			this.#failPairing(err instanceof SessionError ? err : new SessionError('upstream', describeError(err)))
		})
		return pairing.ready.promise
	}

	async status({ connect }: { connect: boolean }): Promise<StatusResult> {
		if (connect && this.#state.kind === 'paired') {
			const connected = await this.#connect()
			return { ...this.#snapshot(), connected }
		}
		return this.#snapshot()
	}

	async logout(): Promise<StatusResult> {
		if (this.#state.kind === 'paired' && (await this.#connect())) {
			const attempt = this.#current
			if (attempt) {
				attempt.ended = true // Baileys closes with loggedOut; that must not record a revocation
				await withTimeout(attempt.socket.logout().catch(() => {}), REMOTE_LOGOUT_WAIT_MS, undefined)
			}
		}
		const pairing = this.#pairing
		if (pairing) {
			this.#pairing = undefined
			pairing.timers.forEach(clearTimeout)
			pairing.ready.reject(new SessionError('conflict', 'pairing cancelled by logout'))
		}
		if (this.#current) this.#end(this.#current)
		this.#qr = undefined
		this.#apply({ type: 'logout_completed' }, { wipe: true })
		return this.#snapshot()
	}

	#snapshot(): StatusResult {
		return this.#state.kind === 'pairing' && this.#qr ? { state: this.#state, qr: this.#qr } : { state: this.#state }
	}

	#apply(event: SessionEvent, { wipe = false } = {}): void {
		const next = transition(this.#state, event)
		if (wipe) this.#auth.reset(next)
		else this.#auth.saveState(next)
		this.#state = next
	}

	async #connect(): Promise<boolean> {
		let attempt: Attempt
		try {
			attempt = await this.#ensureAttempt('connect')
		} catch {
			return false
		}
		const connected = await withTimeout(attempt.opened.promise, CONNECT_WAIT_MS, false)
		if (!connected) this.#end(attempt)
		return connected
	}

	#ensureAttempt(purpose: 'pairing' | 'connect'): Promise<Attempt> {
		if (this.#current) return Promise.resolve(this.#current)
		this.#opening ??= this.#open(purpose).finally(() => {
			this.#opening = undefined
		})
		return this.#opening
	}

	async #open(purpose: 'pairing' | 'connect'): Promise<Attempt> {
		const latest = await fetchWaVersion()
		if (!latest.ok) throw new SessionError('upstream', `could not fetch the WhatsApp Web version: ${latest.error}`)
		if (purpose === 'pairing' ? !this.#pairing : this.#state.kind !== 'paired') {
			throw new SessionError('conflict', 'the session changed while connecting')
		}
		const stored = this.#auth.loadCreds()
		if (!stored && purpose === 'connect') throw new SessionError('conflict', 'no stored credentials')
		const creds = stored ?? initAuthCreds()
		const socket = makeWASocket({
			version: latest.version,
			auth: { creds, keys: this.#auth.keys },
			logger: silentLogger,
			syncFullHistory: false,
			markOnlineOnConnect: false,
			shouldSyncHistoryMessage: () => false,
		})
		const attempt: Attempt = { socket, creds, opened: deferred(), ended: false }
		this.#current = attempt
		// Registered first so creds reach storage before any other handler sees the event.
		socket.ev.on('creds.update', () => {
			if (!attempt.ended) this.#auth.saveCreds(creds)
		})
		socket.ev.on('connection.update', (update) => this.#onConnection(attempt, update))
		return attempt
	}

	#onConnection(attempt: Attempt, update: Partial<ConnectionState>): void {
		if (attempt.ended) return
		if (update.qr) this.#onQr(attempt, update.qr)
		if (update.connection === 'open') this.#onOpen(attempt)
		else if (update.connection === 'close') this.#onClose(attempt, update.lastDisconnect?.error)
	}

	#onQr(attempt: Attempt, qr: string): void {
		const pairing = this.#pairing
		if (!pairing) return
		if (pairing.method === 'qr') {
			this.#qr = qr
			pairing.result = { method: 'qr', qr }
			pairing.ready.resolve(pairing.result)
			return
		}
		if (pairing.codeRequested || pairing.phone === undefined) return
		pairing.codeRequested = true
		attempt.socket.requestPairingCode(pairing.phone).then(
			(code) => {
				pairing.result = { method: 'code', code }
				pairing.ready.resolve(pairing.result)
			},
			(err: unknown) => this.#failPairing(new SessionError('upstream', describeError(err))),
		)
	}

	#onOpen(attempt: Attempt): void {
		attempt.opened.resolve(true)
		attempt.settleTimer = setTimeout(() => this.#end(attempt), SETTLE_MS)
		if (this.#state.kind !== 'pairing') return
		const jid = attempt.creds.me?.id
		if (!jid) return this.#failPairing(new SessionError('upstream', 'connected without an account'))
		this.#clearPairing()
		this.#apply({ type: 'paired', jid, at: Date.now() })
	}

	#onClose(attempt: Attempt, error: unknown): void {
		const code = disconnectCode(error)
		const reason = describeError(error ?? 'connection closed')
		this.#end(attempt)
		if (code === DisconnectReason.loggedOut) {
			const pairing = this.#clearPairing()
			pairing?.ready.reject(new SessionError('upstream', reason))
			this.#apply({ type: 'logged_out', reason, at: Date.now() })
			return
		}
		const pairing = this.#pairing
		if (!pairing) return
		if (code === DisconnectReason.restartRequired && !pairing.restarted) {
			pairing.restarted = true
			void this.#ensureAttempt('pairing').catch((err: unknown) => {
				this.#failPairing(err instanceof SessionError ? err : new SessionError('upstream', describeError(err)))
			})
			return
		}
		this.#failPairing(new SessionError('upstream', reason))
	}

	#clearPairing(): Pairing | undefined {
		const pairing = this.#pairing
		this.#pairing = undefined
		this.#qr = undefined
		pairing?.timers.forEach(clearTimeout)
		return pairing
	}

	#failPairing(error: SessionError): void {
		const pairing = this.#clearPairing()
		pairing?.ready.reject(error)
		if (this.#current) this.#end(this.#current)
		this.#abandonPairing(error.message)
	}

	// Never-paired credentials are useless, and a leftover `me` would make the next attempt log in instead of pairing.
	#abandonPairing(reason: string): void {
		if (this.#state.kind !== 'pairing') return
		const stored = this.#auth.loadCreds()
		if (stored?.account && stored.me?.id) {
			this.#apply({ type: 'paired', jid: stored.me.id, at: Date.now() }) // WhatsApp already linked the device; wiping now would orphan it on the phone
			return
		}
		this.#apply({ type: 'pairing_failed', reason, at: Date.now() }, { wipe: true })
	}

	#end(attempt: Attempt): void {
		attempt.ended = true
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
