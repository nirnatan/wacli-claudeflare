/** What opened a connection. Add a name when a new path opens one. */
export type ConnectName = 'pairing' | 'status' | 'logout' | 'handshake'

/** How a connection attempt ended. `restartRequired` is WhatsApp asking for the reconnect that follows a pairing. */
export type ConnectEnding = 'closed' | 'loggedOut' | 'restartRequired' | 'failed' | 'cancelled'

export interface LogError {
	code: string
	message: string
}

type Outcome = { outcome: 'ok' } | { outcome: 'error'; error: LogError }

/** One line per run of a kind. A new kind (`sync`, `alarm`) is a new member here, so a line carries only fields its kind declares. */
export type LogLine = (
	| { kind: 'command'; name: unknown } // unknown: an RPC caller can send any command name, of any type
	| { kind: 'connect'; name: ConnectName; ending: ConnectEnding }
) & { account: string; durationMs: number } & Outcome

export const MAX_MESSAGE_LENGTH = 200

const JID = /[\w.:-]+@(?:s\.whatsapp\.net|c\.us|g\.us|lid|hosted(?:\.lid)?|broadcast|newsletter|bot)\b/gi
const DIGIT_RUN = /\d{7,}/g

/** Error text can quote input or come from Baileys, so it is masked and cut before it is logged. */
export function redact(text: string): string {
	const masked = text.replace(JID, '<jid>').replace(DIGIT_RUN, '<digits>')
	return masked.length > MAX_MESSAGE_LENGTH ? `${masked.slice(0, MAX_MESSAGE_LENGTH)}…` : masked
}

/** The one place a line is written. A failure goes to `console.error` so Workers Logs shows it at error level. */
export function log(line: LogLine): void {
	const name = redact(String(line.name))
	if (line.outcome === 'ok') return console.log({ ...line, name })
	console.error({ ...line, name, error: { code: line.error.code, message: redact(line.error.message) } })
}

export interface ConnectReport {
	account: string
	name: ConnectName
	ending: ConnectEnding
	opened: boolean
	durationMs: number // time until it opened, or until it ended when it never did
	message?: string
}

/** An attempt that never opened is a failure, except the handover WhatsApp asks for after a pairing. */
export function logConnect({ account, name, ending, opened, durationMs, message }: ConnectReport): void {
	const line = { kind: 'connect', name, ending, account, durationMs } as const
	if (opened || ending === 'restartRequired') return log({ ...line, outcome: 'ok' })
	log({ ...line, outcome: 'error', error: { code: ending, message: message ?? 'ended before it opened' } })
}
