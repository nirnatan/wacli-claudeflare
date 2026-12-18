import type { CommandFailureCode } from './commands/define'
import type { ConnectEnding, ConnectionEnded, ConnectName } from './wa/connection'
import type { SessionErrorCode } from './wa/errors'
import type { PairingKeyCheck } from './wa/pairing-key-check'
import type { ProtobufCheck } from './wa/protobuf-check'
import type { PairingEnded, SessionReport } from './wa/session'
import type { AppStateReport } from './wa/app-state'
import type { GroupFetchReport } from './wa/group-fetch'
import type { DrainReport, SyncCounters } from './wa/intake'
import type { RunStop } from './wa/sync-run'
import type { SyncErrorCode, SyncOutcome, SyncTrigger } from './wa/sync-state'

/** Why a download of a message's file did not give the caller its bytes, as the `media` line says it. `media_mac` is a file whose integrity check failed. */
export type MediaFailure = 'media_mac' | 'not_found' | 'upstream' | 'timeout' | 'too_large' | 'aborted'

/** The failure codes each kind can carry. A new kind or code fails to compile until `LEVEL` classifies it. */
interface FailureCodes {
	command: CommandFailureCode
	connect: Exclude<ConnectEnding, 'loggedOut' | 'cancelled'>
	pairing: SessionErrorCode
	pairingKey: 'failed'
	protobuf: 'failed'
	sync: SyncErrorCode | 'deadline' | 'ingest'
	media: MediaFailure
	alarm: 'internal'
	unexpected: 'internal'
	dependency: 'console' | 'logger'
}

type Level = 'warn' | 'error'
export type Surface = 'api' | 'page' | 'mcp'

/** Cloudflare's issue detection counts error-level logs, so a caller's mistake is a warning and only a real failure is an error. */
const LEVEL = {
	command: { params: 'warn', forbidden: 'warn', conflict: 'warn', budget: 'warn', not_found: 'warn', upstream: 'error', timeout: 'error', internal: 'error' },
	connect: { closed: 'error', revoked: 'error', restartRequired: 'error', unlinkFailed: 'error', failed: 'error', timeout: 'error' },
	pairing: { conflict: 'warn', upstream: 'error', timeout: 'error' },
	pairingKey: { failed: 'error' },
	protobuf: { failed: 'error' },
	sync: { conflict: 'warn', budget: 'warn', deadline: 'warn', interrupted: 'warn', upstream: 'error', timeout: 'error', revoked: 'error', internal: 'error', ingest: 'error' }, // every merge cuts a run; a stored failure of ingest is a programming error or malformed input
	media: { media_mac: 'error', not_found: 'warn', upstream: 'error', timeout: 'error', too_large: 'warn', aborted: 'warn' }, // a file WhatsApp dropped, one that is too big and a client that went away are not outages
	alarm: { internal: 'error' },
	unexpected: { internal: 'error' },
	dependency: { console: 'warn', logger: 'warn' }, // the service cannot tell a dependency's noise from its failure, so it never counts as an outage
} as const satisfies { [K in keyof FailureCodes]: Record<FailureCodes[K], Level> }

interface Fields {
	command: { name: string; account: string; durationMs: number }
	connect: { openedBy: ConnectName; ending: ConnectEnding; account: string; openMs?: number; durationMs: number }
	pairing: { method: PairingEnded['method']; account: string; durationMs: number }
	pairingKey: { account: string; capped?: boolean; durationMs?: number }
	protobuf: { account: string }
	sync: { trigger: SyncTrigger; account: string; run: SyncOutcome; durationMs: number; ended?: RunStop; lateMs?: number; counters: SyncCounters; drain?: DrainReport; groupFetch?: GroupFetchReport; appState?: AppStateReport; consecutiveFailures: number; budgetRows: number; budgetLimit: number; budgetFallback?: true; intervalFallback?: true }
	media: { account: string; mediaKind: string; bytes: number; durationMs: number }
	alarm: { account: string; durationMs: number }
	unexpected: { surface: Surface }
	dependency: { method: Level }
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

/** One download of a message's file: what kind it was and how many bytes went out, never its name, its address, a key or who sent it. */
export const mediaLine = (account: string, mediaKind: string, bytes: number, durationMs: number, failure?: Failure<MediaFailure>): LogLine => ({ kind: 'media', account, mediaKind, bytes, durationMs, ...outcome(failure) })

/** What a run reports to its log line: its state after it, and what it counted. */
export interface SyncLogged {
	trigger: SyncTrigger
	run: SyncOutcome
	durationMs: number
	ended?: RunStop
	lateMs?: number // how long after `next_sync_at` the alarm that started the run fired
	error?: { code: SyncErrorCode; message: string } // why the run did not end ok, as `sync_state` records it
	counters: SyncCounters
	drain?: DrainReport // what decided when an opened run stopped; absent when it never opened
	groupFetch?: GroupFetchReport // the run's query for the groups the account is in; absent when it asked none
	appState?: AppStateReport // the initial app-state sync the run started owing; absent when nothing was owed
	consecutiveFailures: number
	budgetRows: number
	budgetLimit: number
	budgetFallback?: true
	intervalFallback?: true
}

/** The one failure a run line carries. A run-level error comes first, then a failure of ingest, then the budget, then a run that never drained. */
function syncFailure({ run, error, counters }: SyncLogged): Failure<FailureCodes['sync']> | undefined {
	if (error && error.code !== 'budget') return error
	if (counters.failures > 0) return { code: 'ingest', message: counters.firstFailure ?? 'an event could not be stored' }
	if (error) return error
	return run === 'partial' ? { code: 'deadline', message: 'the run hit its deadline before the queue drained' } : undefined
}

export const syncLine = (account: string, logged: SyncLogged): LogLine => {
	const { trigger, run, durationMs, ended, lateMs, counters, drain, groupFetch, appState, consecutiveFailures, budgetRows, budgetLimit, budgetFallback, intervalFallback } = logged
	return {
		kind: 'sync',
		trigger,
		account,
		run,
		durationMs,
		...(ended ? { ended } : {}),
		...(lateMs === undefined ? {} : { lateMs }),
		counters,
		...(drain ? { drain } : {}),
		...(groupFetch ? { groupFetch } : {}),
		...(appState ? { appState } : {}),
		consecutiveFailures,
		budgetRows,
		budgetLimit,
		...(budgetFallback ? { budgetFallback } : {}),
		...(intervalFallback ? { intervalFallback } : {}),
		...outcome(syncFailure(logged)),
	}
}

/** A failure to set or clear the alarm. A fired alarm's run is the `sync` line. */
export const alarmLine = (account: string, durationMs: number, message: string): LogLine => ({ kind: 'alarm', account, durationMs, ...outcome({ code: 'internal', message }) })

/** An error nothing expected, caught where a request enters: the gateway for the API, `handleUi` for the pages. A command that fails is the `command` line. */
export const unexpectedLine = (surface: Surface, message: string): LogLine => ({ kind: 'unexpected', surface, outcome: 'error', error: { code: 'internal', message } })

/** A dependency's console warning or error. Only a first argument that is text is kept, so an object, an error's stack or a class instance is never serialized. */
export const dependencyLine = (method: Level, args: unknown[]): LogLine => ({
	kind: 'dependency',
	method,
	outcome: 'error',
	error: { code: 'console', message: textOf(args[0]) },
})

const textOf = (arg: unknown): string => (typeof arg === 'string' ? arg : `<${typeof arg}>`)

/** A warning or an error from Baileys' own logger, pino style: `(obj, msg)` or `(msg, ...)`. Only the message text is kept, never the object. */
export const loggerLine = (method: Level, args: unknown[]): LogLine => ({
	kind: 'dependency',
	method,
	outcome: 'error',
	error: { code: 'logger', message: textOf(typeof args[1] === 'string' && typeof args[0] !== 'string' ? args[1] : args[0]) },
})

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
		case 'sync':
			return LEVEL.sync[line.error.code]
		case 'media':
			return LEVEL.media[line.error.code]
		case 'alarm':
			return LEVEL.alarm[line.error.code]
		case 'unexpected':
			return LEVEL.unexpected[line.error.code]
		case 'dependency':
			return LEVEL.dependency[line.error.code]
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
		realConsole[levelOf(line)](scrub(line))
	} catch {} // a line that cannot be written is dropped, so it never breaks a command
}

type RealConsole = Record<'log' | Level, (line: unknown) => void>
type GuardedConsole = Console & { [GUARD]?: RealConsole }
const GUARD = Symbol.for('wacli.console-guard') // shared by every copy of this module, so a second install finds the first

/** The console's own methods and its class's, which a runtime may add to; not what every object inherits. */
function methodNames(target: object): string[] {
	const names = new Set<string>()
	for (let level: object | null = target; level !== null && level !== Object.prototype; level = Object.getPrototypeOf(level) as object | null)
		for (const name of Object.getOwnPropertyNames(level)) names.add(name)
	return [...names].filter((name) => name !== 'constructor' && typeof Reflect.get(target, name) === 'function')
}

const unguarded = (name: string) => `installConsoleGuard: console.${name} did not accept the guard, so a dependency could still write raw lines`

/**
 * Replaces every method of the console, so no code but `log` writes a raw line: dependencies call `console` directly and can print
 * key material. A warning or an error becomes one `dependency` line, and every other call is dropped. Returns the runtime's own
 * methods, which only `log` writes through. A second install returns the first one's. Throws when a method cannot be replaced, so a Worker that cannot guard its console does not start.
 */
export function installConsoleGuard(target: GuardedConsole = console): RealConsole {
	const installed = target[GUARD]
	if (installed) return installed
	const real: RealConsole = { log: target.log.bind(target), warn: target.warn.bind(target), error: target.error.bind(target) }
	for (const name of methodNames(target)) {
		const guard = name === 'warn' || name === 'error' ? (...args: unknown[]) => log(dependencyLine(name, args)) : () => {}
		if (!Reflect.set(target, name, guard)) throw new Error(unguarded(name))
	}
	if (!Reflect.defineProperty(target, GUARD, { value: real })) throw new Error(unguarded('(the install marker)'))
	return real
}

/** Installed when this module loads, which the gateway makes the first thing its bundle does, in the Worker and in each `Account` object. */
export const realConsole = installConsoleGuard()
