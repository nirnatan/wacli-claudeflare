import { initAuthCreds } from 'baileys'
import type { AuthStore, WipeReason } from './auth-store'
import { APP_STATE } from './app-state'
import { Connection } from './connection'
import type { AttachSocket, CloseReason, ConnectionEnded, ConnectionEvent, ConnectName, SocketHooks } from './connection'
import { describeError, SessionError } from './errors'
import { transition } from './session-state'
import type { SessionEvent, SessionState } from './session-state'
import type { CreateSocket } from './socket-options'

export const PAIRING_DEADLINE_MS = 3 * 60_000
export const FIRST_PAIRING_DATA_WAIT_MS = 30_000
export const CONNECT_WAIT_MS = 20_000
export const REMOTE_LOGOUT_WAIT_MS = 10_000

export type StartInput = { method: 'qr' } | { method: 'code'; phone: string }
export type Offer = { method: 'qr'; qr: string } | { method: 'code'; code: string }
export type StartResult = Offer | { method: StartInput['method']; linking: true }
type PairingState = Extract<SessionState, { kind: 'pairing' }>
export type PairingStage =
	| { stage: 'requesting'; method: StartInput['method'] } // waiting for WhatsApp to offer a QR or a code
	| { stage: 'offered'; offer: Offer }
	| { stage: 'linking' } // the phone accepted and WhatsApp is finishing the link
export type StatusResult = { state: PairingState; pairing: PairingStage } | { state: Exclude<SessionState, PairingState>; connected?: boolean }

export type Unlink = 'requested' | 'confirmed' | 'not_linked' | 'forced' // requested: WhatsApp got the request but has not answered it
const WIPE_REASON: Record<Unlink, WipeReason> = {
	requested: 'unlink_requested',
	confirmed: 'unlink_confirmed',
	not_linked: 'not_linked',
	forced: 'forced',
}
export interface CancelResult {
	cancelled: boolean // false when nothing was pairing
	state: SessionState
}

export interface LogoutResult {
	state: SessionState
	unlink: Unlink
}

export interface PairingEnded {
	type: 'pairing'
	method: StartInput['method']
	durationMs: number // from the start of the pairing
	failure?: SessionError // absent when the device linked
}

/** What a session tells its owner, who writes the log lines. */
export type SessionReport = ConnectionEnded | PairingEnded

type Progress = { stage: 'waiting' } | { stage: 'requesting' } | { stage: 'offered'; offer: Offer }

interface Pairing {
	readonly input: StartInput
	readonly ready: PromiseWithResolvers<StartResult>
	readonly timers: ReturnType<typeof setTimeout>[]
	readonly startedAt: number
	progress: Progress
	restarted: boolean
}

const sameInput = (a: StartInput, b: StartInput): boolean =>
	a.method === 'qr' ? b.method === 'qr' : b.method === 'code' && a.phone === b.phone

export class Session<H extends SocketHooks = SocketHooks> {
	readonly #auth: AuthStore
	readonly #connection: Connection<H>
	readonly #report: (report: SessionReport) => void
	#state: SessionState
	#pairing: Pairing | undefined
	#watcher: ((state: SessionState) => void) | undefined
	#linked: (() => void) | undefined

	constructor(auth: AuthStore, createSocket: CreateSocket, report: (report: SessionReport) => void, attach: AttachSocket<H>) {
		this.#auth = auth
		this.#report = report
		this.#connection = new Connection(auth, createSocket, (event) => this.#onConnection(event), attach)
		this.#state = auth.loadState()
		if (this.#state.kind === 'pairing') this.#abandonPairing()
	}

	get state(): SessionState {
		return this.#state
	}

	/** Tells `watcher` after every change of state, so the schedule follows the account: paired, logged out, revoked. Changes while the session loads are not told. */
	watch(watcher: (state: SessionState) => void): void {
		this.#watcher = watcher
	}

	/** Tells `handler` when a pairing completes on its open connection, so the first sync can take that connection over before anything settles it. */
	onLinked(handler: () => void): void {
		this.#linked = handler
	}

	/** Opens the connection a sync run or a send uses, or joins the one in flight, and resolves its intake, or `undefined` when it did not open. Its caller, not a settle timer, ends it. */
	openForRun(trigger: Extract<ConnectName, 'alarm' | 'command' | 'pairing' | 'send'>): Promise<H | undefined> {
		return this.#connect(trigger, true)
	}

	/** Ends the connection `openForRun` opened, if it is still open: what Baileys holds is written, the socket closed, and the attempt reports `cancelled`. */
	concludeRun(intake: H): void {
		this.#connection.conclude(intake, 'ended by its caller')
	}

	async start(input: StartInput): Promise<StartResult> {
		if (this.#state.kind === 'paired') throw new SessionError('conflict', 'already paired; run auth.logout first')
		if (this.#state.kind === 'revoked') throw new SessionError('conflict', 'session was revoked; run auth.logout first')

		const live = this.#pairing
		if (live) {
			if (!sameInput(live.input, input)) {
				throw new SessionError('conflict', 'a pairing attempt with different parameters is already in progress')
			}
			if (this.#acceptedJid()) return { method: live.input.method, linking: true }
			return live.progress.stage === 'offered' ? live.progress.offer : live.ready.promise
		}

		const pairing: Pairing = { input, ready: Promise.withResolvers(), timers: [], startedAt: Date.now(), progress: { stage: 'waiting' }, restarted: false }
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
		this.#apply({ type: 'pairing_started', method: input.method, at: pairing.startedAt })
		this.#openForPairing(pairing)
		return pairing.ready.promise
	}

	async status({ connect }: { connect: boolean }): Promise<StatusResult> {
		if (connect && this.#state.kind === 'paired') {
			const connected = (await this.#connect('status')) !== undefined
			return { state: this.#state, connected } // read after the connect, which can revoke the session
		}
		return this.#snapshot()
	}

	/** Ends a pairing the phone has not accepted. One synchronous step, so a stale caller cannot unlink a device that has just linked. */
	cancel(): CancelResult {
		const pairing = this.#pairing
		if (!pairing) return { cancelled: false, state: this.#state }
		if (this.#acceptedJid()) throw new SessionError('conflict', 'the phone has already accepted this pairing, so it cannot be cancelled; use auth.logout to unlink the device')
		this.#endPairing(pairing, new SessionError('conflict', 'pairing cancelled'))
		this.#connection.end()
		this.#abandonPairing()
		return { cancelled: true, state: this.#state }
	}

	async logout({ force }: { force: boolean }): Promise<LogoutResult> {
		const pairing = this.#pairing
		if (pairing) this.#endPairing(pairing, new SessionError('conflict', 'pairing cancelled by logout'))
		const accepted = this.#acceptedJid()
		if (accepted) this.#apply({ type: 'paired', jid: accepted, at: Date.now() }) // the phone already lists this device
		const linked = this.#state.kind === 'paired' || this.#state.kind === 'revoked'
		const unlink = linked ? await this.#unlink(force) : 'not_linked'
		this.#connection.end()
		this.#apply({ type: 'logout_completed' }, WIPE_REASON[unlink])
		return { state: this.#state, unlink }
	}

	async #unlink(force: boolean): Promise<Unlink> {
		const requested = this.#state.kind === 'paired' && (await this.#connect('logout')) !== undefined && (await this.#connection.logout(REMOTE_LOGOUT_WAIT_MS))
		if (this.#state.kind === 'revoked') return 'confirmed' // WhatsApp closed the session with loggedOut
		if (requested) return 'requested'
		if (force) return 'forced'
		throw new SessionError('upstream', 'could not send the unlink request to WhatsApp, so the device stays linked; retry, or pass force to delete it here anyway')
	}

	#snapshot(): StatusResult {
		const state = this.#state
		return state.kind === 'pairing' ? { state, pairing: this.#stage(state) } : { state }
	}

	#stage({ method, jid }: PairingState): PairingStage {
		if (jid) return { stage: 'linking' }
		const progress = this.#pairing?.progress
		return progress?.stage === 'offered' ? progress : { stage: 'requesting', method }
	}

	#apply(event: SessionEvent, wipe?: WipeReason): void {
		const next = transition(this.#state, event)
		if (wipe) this.#auth.reset(next, wipe)
		else this.#auth.saveState(next)
		this.#state = next
		this.#watcher?.(next)
	}

	#connect(openedBy: ConnectName, managed = false): Promise<H | undefined> {
		const creds = this.#auth.loadCreds()
		return creds ? this.#connection.connect(creds, CONNECT_WAIT_MS, openedBy, managed) : Promise.resolve(undefined)
	}

	#openForPairing(pairing: Pairing): void {
		this.#connection.open(this.#auth.loadCreds() ?? { ...initAuthCreds(), appStateOwed: APP_STATE.tries }, pairing.restarted ? 'pairingRestart' : 'pairing').catch((err: unknown) => {
			this.#failPairing(pairing, err instanceof SessionError ? err : new SessionError('upstream', describeError(err)))
		})
	}

	#onConnection(event: ConnectionEvent): void {
		switch (event.type) {
			case 'qr':
				return this.#onQr(event)
			case 'accepted':
				return this.#apply({ type: 'accepted', jid: event.jid })
			case 'open':
				return this.#onOpen()
			case 'close':
				return this.#onClose(event.reason, event.message)
			case 'ended':
				return this.#report(event)
		}
	}

	#onQr({ qr, requestPairingCode }: Extract<ConnectionEvent, { type: 'qr' }>): void {
		const pairing = this.#pairing
		if (!pairing) return
		const { input } = pairing
		if (this.#acceptedJid()) return
		if (input.method === 'qr') {
			const offer: Offer = { method: 'qr', qr }
			pairing.progress = { stage: 'offered', offer }
			pairing.ready.resolve(offer)
			return
		}
		if (pairing.progress.stage !== 'waiting') return
		pairing.progress = { stage: 'requesting' }
		requestPairingCode(input.phone).then(
			(code) => {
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
		const jid = this.#acceptedJid()
		if (!jid) return this.#failPairing(pairing, new SessionError('upstream', 'connected without an account'))
		this.#endPairing(pairing)
		this.#apply({ type: 'paired', jid, at: Date.now() })
		this.#linked?.()
	}

	#onClose(reason: CloseReason, message: string): void {
		const pairing = this.#pairing
		if (reason === 'revoked') {
			const error = new SessionError('upstream', message)
			if (pairing && !this.#acceptedJid()) return this.#failPairing(pairing, error)
			if (pairing) this.#endPairing(pairing, error)
			return this.#apply({ type: 'logged_out', reason: message, at: Date.now() })
		}
		if (!pairing) return
		if (reason === 'restartRequired' && !pairing.restarted) {
			pairing.restarted = true
			this.#openForPairing(pairing)
			return
		}
		this.#failPairing(pairing, new SessionError('upstream', message))
	}

	#endPairing(pairing: Pairing, failure?: SessionError): void {
		this.#pairing = undefined
		pairing.timers.forEach(clearTimeout)
		if (failure) pairing.ready.reject(failure)
		this.#report({ type: 'pairing', method: pairing.input.method, durationMs: Date.now() - pairing.startedAt, ...(failure ? { failure } : {}) })
	}

	#failPairing(pairing: Pairing, error: SessionError): void {
		if (this.#pairing !== pairing) return // a newer pairing or a logout replaced it
		this.#endPairing(pairing, error)
		this.#connection.end(error)
		this.#abandonPairing()
	}

	#abandonPairing(): void {
		const jid = this.#linkedJid()
		if (jid) return this.#apply({ type: 'paired', jid, at: Date.now() }) // the phone already lists this device, so its creds must stay
		this.#apply({ type: 'pairing_failed' }, 'not_linked')
	}

	#linkedJid(): string | undefined {
		const accepted = this.#acceptedJid()
		if (accepted) return accepted
		const creds = this.#auth.loadCreds() // rows written before acceptance was recorded in the state hold linked creds without a jid
		return creds?.account ? creds.me?.id : undefined
	}

	#acceptedJid(): string | undefined {
		return this.#state.kind === 'pairing' ? this.#state.jid : undefined
	}
}
