import type { CommandFailureCode } from './commands/define'
import type { ConnectEnding, ConnectionEnded, ConnectName } from './wa/connection'
import type { SessionErrorCode } from './wa/errors'
import type { PairingKeyCheck } from './wa/pairing-key-check'
import type { ProtobufCheck } from './wa/protobuf-check'
import type { PairingEnded, SessionReport } from './wa/session'

/** The failure codes each kind can carry. A new kind or code fails to compile until `LEVEL` classifies it. */
interface FailureCodes {
	command: CommandFailureCode
	connect: Exclude<ConnectEnding, 'loggedOut' | 'cancelled'>
	pairing: SessionErrorCode
	pairingKey: 'failed'
	protobuf: 'failed'
	unexpected: 'internal'
}

type Level = 'warn' | 'error'
export type Surface = 'api' | 'page'

/** Cloudflare's issue detection counts error-level logs, so a caller's mistake is a warning and only a real failure is an error. */
const LEVEL = {
	command: { params: 'warn', forbidden: 'warn', conflict: 'warn', upstream: 'error', timeout: 'error', internal: 'error' },
	connect: { closed: 'error', revoked: 'error', restartRequired: 'error', unlinkFailed: 'error', failed: 'error', timeout: 'error' },
	pairing: { conflict: 'warn', upstream: 'error', timeout: 'error' },
	pairingKey: { failed: 'error' },
	protobuf: { failed: 'error' },
	unexpected: { internal: 'error' },
} as const satisfies { [K in keyof FailureCodes]: Record<FailureCodes[K], Level> }

interface Fields {
	command: { name: string; account: string; durationMs: number }
	connect: { openedBy: ConnectName; ending: ConnectEnding; account: string; openMs?: number; durationMs: number }
	pairing: { method: PairingEnded['method']; account: string; durationMs: number }
	pairingKey: { account: string; capped?: boolean; durationMs?: number }
	protobuf: { account: string }
	unexpected: { surface: Surface }
}

interface Failure<Code> {
	code: Code
	message: string
}

type Outcome<Code> = { outcome: 'ok' } | { outcome: 'error'; error: Failure<Code> }

/** One line per run of a kind. A new kind (`sync`, `alarm`) is a new member of `Fields`, so a line carries only fields its kind declares. */
export type LogLine = { [K in keyof Fields]: { kind: K } & Fields[K] & Outcome<FailureCodes[K]> }[keyof Fields]

const outcome = <Code>(failure: Failure<Code> | undefined): Outcome<Code> =>
	failure ? { outcome: 'error', error: { code: failure.code, message: failure.message } } : { outcome: 'ok' }

export const commandLine = (account: string, name: string, durationMs: number, failure?: Failure<CommandFailureCode>): LogLine => ({
	kind: 'command',
	name,
	account,
	durationMs,
	...outcome(failure),
})

function connectFailure({ ending, openedBy, openMs }: ConnectionEnded): FailureCodes['connect'] | undefined {
	switch (ending) {
		case 'loggedOut':
		case 'cancelled':
			return undefined
		case 'closed':
			return openMs === undefined ? ending : undefined
		case 'restartRequired':
			return openedBy === 'pairing' ? undefined : ending // the handover WhatsApp asks for once the phone accepts
		case 'revoked':
		case 'unlinkFailed':
		case 'failed':
		case 'timeout':
			return ending
	}
}

export function connectLine(account: string, ended: ConnectionEnded): LogLine {
	const { openedBy, ending, openMs, durationMs, message } = ended
	const code = connectFailure(ended)
	return { kind: 'connect', openedBy, ending, account, ...(openMs === undefined ? {} : { openMs }), durationMs, ...outcome(code && { code, message }) }
}

export const pairingLine = (account: string, { method, durationMs, failure }: PairingEnded): LogLine => ({
	kind: 'pairing',
	method,
	account,
	durationMs,
	...outcome(failure && { code: failure.code, message: failure.message }),
})

export const pairingKeyLine = (account: string, check: PairingKeyCheck): LogLine => ({
	kind: 'pairingKey',
	account,
	...(check.capped === undefined ? {} : { capped: check.capped }),
	...(check.ms === undefined ? {} : { durationMs: check.ms }),
	...outcome(check.ok ? undefined : { code: 'failed', message: check.error }),
})

export const protobufLine = (account: string, check: ProtobufCheck): LogLine => ({
	kind: 'protobuf',
	account,
	...outcome(check.ok ? undefined : { code: 'failed', message: check.error }),
})

/** An error nothing expected, caught where a request enters: the gateway for the API, `handleUi` for the pages. A command that fails is the `command` line. */
export const unexpectedLine = (surface: Surface, message: string): LogLine => ({ kind: 'unexpected', surface, outcome: 'error', error: { code: 'internal', message } })

/** Writes what a session reports for one account. */
export const sessionLog =
	(account: string) =>
	(report: SessionReport): void =>
		log(report.type === 'ended' ? connectLine(account, report) : pairingLine(account, report))

export const MAX_MESSAGE_LENGTH = 200
const SCAN_LENGTH = 1_000

// Each pattern starts only where its run starts (the lookbehind), so a long run is scanned once, not once per position.
const MASKS: [RegExp, (match: string) => string][] = [
	[/(?<![\w.:-])[\w.:-]+@(?:s\.whatsapp\.net|c\.us|g\.us|lid|hosted(?:\.lid)?|broadcast|newsletter|bot)\b/gi, () => '<jid>'],
	[/(?<![A-Za-z0-9+/=])[A-Za-z0-9+/=]{16,}/g, () => '<secret>'], // hex or base64: tokens, keys, QR text
	[/\+?\(?\d+(?:[ .()-]{1,3}\d+)*/g, (match) => (match.replace(/\D/g, '').length >= 7 ? '<digits>' : match)], // phone numbers, with or without separators
	[/(?<![A-Za-z0-9-])[A-Z0-9]{4}-?[A-Z0-9]{4}(?![A-Za-z0-9-])/g, () => '<code>'], // pairing codes
]

/** Masks what a line must never carry, then cuts to `MAX_MESSAGE_LENGTH`. Only the first `SCAN_LENGTH` characters are read. */
export function redact(text: string): string {
	const masked = MASKS.reduce((current, [pattern, mask]) => current.replace(pattern, mask), text.slice(0, SCAN_LENGTH))
	return masked.length > MAX_MESSAGE_LENGTH || text.length > SCAN_LENGTH ? `${masked.slice(0, MAX_MESSAGE_LENGTH)}…` : masked
}

function levelOf(line: LogLine): 'log' | Level {
	if (line.outcome === 'ok') return 'log'
	switch (line.kind) {
		case 'command':
			return LEVEL.command[line.error.code]
		case 'connect':
			return LEVEL.connect[line.error.code]
		case 'pairing':
			return LEVEL.pairing[line.error.code]
		case 'pairingKey':
			return LEVEL.pairingKey[line.error.code]
		case 'protobuf':
			return LEVEL.protobuf[line.error.code]
		case 'unexpected':
			return LEVEL.unexpected[line.error.code]
	}
}

const scrub = (value: unknown): unknown => {
	if (typeof value === 'string') return redact(value)
	if (typeof value !== 'object' || value === null) return value
	return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, scrub(field)]))
}

/** The one place a line is written. Every string in it is redacted here, and a failure to write never reaches the code it reports on. */
export function log(line: LogLine): void {
	try {
		console[levelOf(line)](scrub(line))
	} catch {} // a line that cannot be written is dropped, so it never breaks a command
}
