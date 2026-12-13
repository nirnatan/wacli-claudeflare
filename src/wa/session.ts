import { initAuthCreds } from 'baileys'
import type { AuthStore } from './auth-store'
import { Connection, deferred } from './connection'
import type { CloseReason, ConnectionEvent, Deferred } from './connection'
import { describeError, SessionError } from './errors'
import { transition } from './session-state'
import type { SessionEvent, SessionState } from './session-state'
import { createWaSocket } from './socket-options'
import type { CreateSocket } from './socket-options'

export const PAIRING_DEADLINE_MS = 3 * 60_000
export const FIRST_PAIRING_DATA_WAIT_MS = 30_000
export const CONNECT_WAIT_MS = 20_000
export const REMOTE_LOGOUT_WAIT_MS = 10_000

export type StartInput = { method: 'qr' } | { method: 'code'; phone: string }
type Offer = { method: 'qr'; qr: string } | { method: 'code'; code: string }
export type StartResult = Offer | { method: StartInput['method']; linking: true }
export interface StatusResult {
	state: SessionState
	qr?: string
	linking?: true // the phone accepted and WhatsApp is finishing the link
	connected?: boolean
}

export type Unlink = 'confirmed' | 'not_linked' | 'forced'
export interface LogoutResult {
	state: SessionState
	unlink: Unlink
}

type Progress = { stage: 'waiting' } | { stage: 'requesting' } | { stage: 'offered'; offer: Offer } | { stage: 'accepted' }

interface Pairing {
	readonly input: StartInput
	readonly ready: Deferred<StartResult>
	readonly timers: ReturnType<typeof setTimeout>[]
	progress: Progress
	restarted: boolean
}

const sameInput = (a: StartInput, b: StartInput): boolean =>
	a.method === 'qr' ? b.method === 'qr' : b.method === 'code' && a.phone === b.phone

export class Session {
	readonly #auth: AuthStore
	readonly #connection: Connection
	#state: SessionState
	#pairing: Pairing | undefined

	constructor(auth: AuthStore, createSocket: CreateSocket = createWaSocket) {
		this.#auth = auth
		this.#connection = new Connection(auth, createSocket, (event) => this.#onConnection(event))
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
			if (!sameInput(live.input, input)) {
				throw new SessionError('conflict', 'a pairing attempt with different parameters is already in progress')
			}
			if (live.progress.stage === 'accepted') return { method: live.input.method, linking: true }
			return live.progress.stage === 'offered' ? live.progress.offer : live.ready.promise
		}

		const pairing: Pairing = { input, ready: deferred(), timers: [], progress: { stage: 'waiting' }, restarted: false }
		pairing.ready.promise.catch(() => {})
		pairing.timers.push(
			setTimeout(() => this.#failPairing(pairing, new SessionError('timeout', 'pairing timed out')), PAIRING_DEADLINE_MS),
			setTimeout(() => {
				if (pairing.progress.stage === 'waiting' || pairing.progress.stage === 'requesting') {
					this.#failPairing(pairing, new SessionError('timeout', 'WhatsApp did not offer a way to pair in time'))
				}
			}, FIRST_PAIRING_DATA_WAIT_MS),
		)
		this.#pairing = pairing
		this.#apply({ type: 'pairing_started', method: input.method, at: Date.now() })
		this.#openForPairing(pairing)
		return pairing.ready.promise
	}

	async status({ connect }: { connect: boolean }): Promise<StatusResult> {
		if (connect && this.#state.kind === 'paired') {
			const connected = await this.#connect()
			return { ...this.#snapshot(), connected }
		}
		return this.#snapshot()
	}

	async logout({ force }: { force: boolean }): Promise<LogoutResult> {
		const pairing = this.#pairing
		if (pairing) {
			this.#endPairing(pairing)
			pairing.ready.reject(new SessionError('conflict', 'pairing cancelled by logout'))
		}
		const jid = this.#linkedJid()
		if (jid && this.#state.kind === 'pairing') this.#apply({ type: 'paired', jid, at: Date.now() }) // the phone already lists this device
		const unlink = jid ? await this.#unlink(force) : 'not_linked'
		this.#connection.end()
		this.#apply({ type: 'logout_completed' }, { wipe: true })
		return { state: this.#state, unlink }
	}

	async #unlink(force: boolean): Promise<Unlink> {
		if (this.#state.kind !== 'revoked' && (await this.#connect()) && (await this.#connection.logout(REMOTE_LOGOUT_WAIT_MS))) {
			return 'confirmed'
		}
		if (this.#state.kind === 'revoked') return 'confirmed' // WhatsApp closed the session with loggedOut
		if (force) return 'forced'
		throw new SessionError('upstream', 'WhatsApp did not confirm the unlink, so the device stays linked; retry, or pass force to delete it here anyway')
	}

	#snapshot(): StatusResult {
		const progress = this.#pairing?.progress
		if (progress?.stage === 'accepted') return { state: this.#state, linking: true }
		if (progress?.stage === 'offered' && progress.offer.method === 'qr') return { state: this.#state, qr: progress.offer.qr }
		return { state: this.#state }
	}

	#apply(event: SessionEvent, { wipe = false } = {}): void {
		const next = transition(this.#state, event)
		if (wipe) this.#auth.reset(next)
		else this.#auth.saveState(next)
		this.#state = next
	}

	#connect(): Promise<boolean> {
		const creds = this.#auth.loadCreds()
		return creds ? this.#connection.connect(creds, CONNECT_WAIT_MS) : Promise.resolve(false)
	}

	#openForPairing(pairing: Pairing): void {
		this.#connection.open(this.#auth.loadCreds() ?? initAuthCreds()).catch((err: unknown) => {
			this.#failPairing(pairing, err instanceof SessionError ? err : new SessionError('upstream', describeError(err)))
		})
	}

	#onConnection(event: ConnectionEvent): void {
		switch (event.type) {
			case 'qr':
				return this.#onQr(event.qr)
			case 'accepted':
				if (this.#pairing) this.#pairing.progress = { stage: 'accepted' }
				return
			case 'open':
				return this.#onOpen()
			case 'close':
				return this.#onClose(event.reason, event.message)
		}
	}

	#onQr(qr: string): void {
		const pairing = this.#pairing
		if (!pairing) return
		const { input } = pairing
		if (pairing.progress.stage === 'accepted') return
		if (input.method === 'qr') {
			const offer: Offer = { method: 'qr', qr }
			pairing.progress = { stage: 'offered', offer }
			pairing.ready.resolve(offer)
			return
		}
		if (pairing.progress.stage !== 'waiting') return
		pairing.progress = { stage: 'requesting' }
		this.#connection.requestPairingCode(input.phone).then(
			(code) => {
				if (pairing.progress.stage !== 'requesting') return
				const offer: Offer = { method: 'code', code }
				pairing.progress = { stage: 'offered', offer }
				pairing.ready.resolve(offer)
			},
			(err: unknown) => this.#failPairing(pairing, new SessionError('upstream', describeError(err))),
		)
	}

	#onOpen(): void {
		const pairing = this.#pairing
		if (!pairing) return
		const jid = this.#auth.loadCreds()?.me?.id
		if (!jid) return this.#failPairing(pairing, new SessionError('upstream', 'connected without an account'))
		this.#endPairing(pairing)
		this.#apply({ type: 'paired', jid, at: Date.now() })
	}

	#onClose(reason: CloseReason, message: string): void {
		const pairing = this.#pairing
		if (reason === 'loggedOut') {
			if (pairing && !this.#linkedJid()) return this.#failPairing(pairing, new SessionError('upstream', message))
			if (pairing) {
				this.#endPairing(pairing)
				pairing.ready.reject(new SessionError('upstream', message))
			}
			this.#apply({ type: 'logged_out', reason: message, at: Date.now() })
			return
		}
		if (!pairing) return
		if (reason === 'restartRequired' && !pairing.restarted) {
			pairing.restarted = true
			this.#openForPairing(pairing)
			return
		}
		this.#failPairing(pairing, new SessionError('upstream', message))
	}

	#endPairing(pairing: Pairing): void {
		this.#pairing = undefined
		pairing.timers.forEach(clearTimeout)
	}

	#failPairing(pairing: Pairing, error: SessionError): void {
		if (this.#pairing !== pairing) return // a newer pairing or a logout replaced it
		this.#endPairing(pairing)
		pairing.ready.reject(error)
		this.#connection.end()
		this.#abandonPairing(error.message)
	}

	// Never-paired credentials are useless, and a leftover `me` would make the next attempt log in instead of pairing.
	#abandonPairing(reason: string): void {
		if (this.#state.kind !== 'pairing') return
		const jid = this.#linkedJid()
		if (jid) return this.#apply({ type: 'paired', jid, at: Date.now() }) // WhatsApp already linked the device; wiping now would orphan it on the phone
		this.#apply({ type: 'pairing_failed', reason, at: Date.now() }, { wipe: true })
	}

	#linkedJid(): string | undefined {
		const creds = this.#auth.loadCreds()
		return creds?.account ? creds.me?.id : undefined
	}
}
