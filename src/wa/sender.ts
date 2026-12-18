import { withTimeout } from './connection'
import { SessionError } from './errors'
import type { Intake } from './intake'
import type { Session } from './session'
import type { SyncRunner } from './sync'

export const SEND_TIMEOUT_MS = 25_000 // WhatsApp's answer to `sendMessage`; past it the delivery is unknown, and the socket is ended
export const SEND_ECHO_POLL_MS = 10
export const SEND_ECHO_POLLS = 50 // at most 500 ms for Baileys to emit the message it sent (`emitOwnEvents`, a tick after `sendMessage` resolves), which the answer needs the store to hold

export interface SendRequest {
	readonly jid: string
	readonly text: string
	readonly messageId: string // made by the caller, who records it before the send: it is how `getMessage` knows the message is ours
}

/** The part of the sender a command sees. `admit` runs when the send's turn has come, before the connection opens, and `mayStill` once it has opened, before the message goes out; each throws to refuse. */
export interface SendPort {
	send(request: SendRequest, admit: () => void, mayStill: () => void): Promise<void>
}

export interface SenderDeps {
	session: Pick<Session<Intake>, 'state' | 'openForRun' | 'concludeRun'>
	sync: Pick<SyncRunner, 'exclusive'>
	frames: () => number // frames written to WhatsApp so far, in this isolate
}

const NOT_SENT = 'could not reach WhatsApp, so nothing was sent; try again shortly'
const UNKNOWN = 'WhatsApp did not confirm the message, so it may or may not have been delivered. It is never sent again by the service: check messages_list for that chat before sending it again'

/**
 * The one place that sends. It runs alone (`SyncRunner.exclusive`): a sync run does not end the socket under it, and the socket is the connection's,
 * opened and ended through `Session`, whose intake stores what it receives. A failure with no frame written since the call began cannot have reached
 * WhatsApp; any other is an unknown delivery. Neither is ever retried, so the message is never on the wire twice. Only opening the connection is tried again.
 */
export class Sender implements SendPort {
	readonly #deps: SenderDeps

	constructor(deps: SenderDeps) {
		this.#deps = deps
	}

	send(request: SendRequest, admit: () => void, mayStill: () => void): Promise<void> {
		return this.#deps.sync.exclusive(() => this.#send(request, admit, mayStill))
	}

	async #send({ jid, text, messageId }: SendRequest, admit: () => void, mayStill: () => void): Promise<void> {
		admit() // after the wait for the run in flight and any send ahead: what the caller was allowed to do is read again here
		const { session, frames } = this.#deps
		if (session.state.kind !== 'paired') throw new SessionError('conflict', 'the account is not paired')
		const intake = (await session.openForRun('send')) ?? (await session.openForRun('send')) // a connection that did not open sent nothing, so one more try
		if (!intake) throw new SessionError('upstream', NOT_SENT)
		try {
			mayStill() // opening can take 40 s: a key revoked or narrowed meanwhile sends nothing
			const before = frames() // isolate-wide: another account's frames can only turn "not sent" into "unknown", which fails safe
			const sent = await withTimeout(intake.socket.sendMessage(jid, { text }, { messageId }).then(() => true, () => false), SEND_TIMEOUT_MS, false)
			if (!sent) throw new SessionError('upstream', frames() === before ? NOT_SENT : UNKNOWN)
			for (let poll = 0; poll < SEND_ECHO_POLLS && !intake.emitted.has(messageId); poll++) await new Promise((resolve) => setTimeout(resolve, SEND_ECHO_POLL_MS))
		} finally {
			session.concludeRun(intake) // flushes what Baileys holds into the store, then ends the socket
		}
	}
}
