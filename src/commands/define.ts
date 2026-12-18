import * as v from 'valibot'
import type { Session } from '../wa/session'
import type { ModeStore } from '../mode-store'
import type { SessionErrorCode } from '../wa/errors'
import type { Sql } from '../db/sql'
import type { Scope } from '../scopes'
import type { SyncPort } from '../wa/sync'
import type { Downloads } from '../media/downloads'
import type { SendPort } from '../wa/sender'
import type { Throttle } from '../throttle'

export class CommandError extends Error {
	readonly code: 'params' | 'forbidden' | 'budget' | 'not_found'
	readonly retryAfterSeconds: number | undefined // for `budget`: seconds until the day's allowance resets

	constructor(code: CommandError['code'], message: string, retryAfterSeconds?: number) {
		super(message)
		this.code = code
		this.retryAfterSeconds = retryAfterSeconds
	}
}

/**
 * What a command does. This is the one place that says how to classify a command. Take the first label that fits, in this order:
 *
 * - `session`: manages the link itself: pairing, logging out, checking the connection. Allowed in both modes. This is a decision:
 *   pairing and logging out do change the linked-devices list on the phone.
 * - `outbound`: does something on WhatsApp that another person or the owner's other devices can see. That is sending a message, media,
 *   a reaction or a poll; editing or deleting a message; marking a chat read (it sends read receipts); typing and presence; group,
 *   profile and block changes; and archive, pin and mute (they sync to the owner's other devices). Refused in read-only mode.
 * - `fetch`: asks WhatsApp or the phone for data, and no person or other device sees anything: downloading media (including asking
 *   the phone to upload it again), history backfill, refreshing group or contact data, subscribing to presence, resyncing app state.
 *   A fetch that also does something visible, such as marking a chat read, is `outbound`.
 * - `local`: changes data kept in this service only.
 * - `read`: only reads local data.
 *
 * Each effect has a scope, which is what a caller's credential must carry (`SCOPE_OF_EFFECT`): `read`, `fetch` needs `sync`, `outbound` needs `send`,
 * `session` and `local` need `admin`, which no bearer token has. A command whose effect gives the wrong scope names its own; none does today.
 *
 * Five labels rather than a send flag, because the label also says whether a command needs a connection: `read` and `local` never
 * connect. The scheduled sync will use that.
 */
/**
 * A command's parameters. Every command builds its object with this, so a missing key is refused in the service's words: valibot's own text
 * would be `Invalid key: Expected "phone" but received undefined`. Each entry's schema carries its own message for a wrong-typed value.
 * A key the command does not take is refused, for REST and MCP alike, naming what it takes and never the key: a misspelt filter must not
 * answer as if it were left out.
 */
export const paramsOf = <const Entries extends v.ObjectEntries>(entries: Entries) => {
	const names = Object.keys(entries)
	const takesOnly = names.length === 0 ? 'this call takes no parameters' : `this call takes only the parameters ${names.join(', ')}`
	return v.strictObject(entries, (issue) => (issue.expected === 'never' ? takesOnly : `${String(issue.path?.[0]?.key)} is required`)) // `never` is valibot's mark for a key the object does not have
}

export type CommandEffect = 'session' | 'outbound' | 'fetch' | 'local' | 'read'

/** The scope a command needs unless it names its own. A new effect does not compile until it has one. */
export const SCOPE_OF_EFFECT: Record<CommandEffect, Scope> = {
	read: 'read',
	fetch: 'sync',
	outbound: 'send',
	session: 'admin', // pairing, cancelling and unlinking change the linked-devices list on the phone
	local: 'admin',
}

const MISSING_SCOPE: Record<Scope, string> = {
	read: 'this token cannot read',
	sync: 'this token cannot sync',
	send: 'this token cannot send',
	admin: 'this token cannot pair or unlink the account; use the pages',
}

/** The one mode rule: the command's check, and a queued send's checks again when its turn comes and once its connection opens. */
export function refuseUnlessSending(modes: Pick<ModeStore, 'mode'>): void {
	if (modes.mode !== 'read-send') throw new CommandError('forbidden', 'sending is turned off, so this service cannot do this on WhatsApp; only the owner can turn it on, from the account page')
}

const READ_ONLY_ALLOWS: ReadonlySet<CommandEffect> = new Set(['session', 'fetch', 'local', 'read'])

export interface CommandContext {
	readonly session: Session
	readonly modes: ModeStore // the owner's switch, read live at each check; only `mode.set` writes it
	readonly sync: SyncPort
	readonly sql: Sql // the read commands' only way into the store
	readonly account: string // the object's name, which a command that writes its own log line names
	readonly downloads: Downloads // the object's open downloads
	readonly viaMcp: boolean // the MCP gateway made the call, so a command may answer in the form a tool result carries; no parameter of a caller sets it
	readonly apiToken: string // the page password until the owner stores one, and what a stored password or Access setting is bound to
	readonly throttle: Throttle // the object's password attempts, shared by the page sign-in and the password change
	readonly scopes: ReadonlySet<Scope> // what the caller's credential carries; the account builds one for each call
	readonly keyId: number | null // which generated key the caller is, from the gateway's match of its bearer; null for every other caller. Its list of chats is the key's own
	readonly send: SendPort
}

export type CommandFailureCode = CommandError['code'] | SessionErrorCode | 'internal'

export interface CommandFailure {
	ok: false
	code: CommandFailureCode
	error: string
	retryAfterSeconds?: number // `budget` only
}

export interface Command<Schema extends v.GenericSchema = v.GenericSchema, Result extends object = object> {
	readonly params: Schema
	readonly effect: CommandEffect
	readonly scope: Scope // what a caller must carry to run it
	readonly answer?: 'bytes' // the result is a file: REST answers its bytes, the CLI writes it to `--out`, MCP returns an image
	readonly tool?: string // the name an agent calls it by over MCP; a command is a tool only when it names one, and only for a caller whose scopes allow it
	readonly description?: string // what an agent reads to choose the tool; every tool has one
	execute(context: CommandContext, rawParams: unknown): Promise<Result>
}

export function defineCommand<Schema extends v.GenericSchema, Result extends object>(spec: {
	readonly effect: CommandEffect
	readonly scope?: Scope // only when the effect's scope is wrong for this command, such as a store-only `local` command an agent should call
	readonly tool?: string
	readonly description?: string
	readonly answer?: 'bytes'
	readonly params: Schema
	run(context: CommandContext, params: v.InferOutput<Schema>): Result | Promise<Result> // a read answers from SQLite synchronously
}): Command<Schema, Result> {
	const scope = spec.scope ?? SCOPE_OF_EFFECT[spec.effect]
	return {
		params: spec.params,
		effect: spec.effect,
		scope,
		answer: spec.answer,
		tool: spec.tool,
		description: spec.description,
		execute: async (context, rawParams) => {
			if (!context.scopes?.has(scope)) throw new CommandError('forbidden', MISSING_SCOPE[scope]) // before anything else: who is asking comes before what is asked
			if (!READ_ONLY_ALLOWS.has(spec.effect)) refuseUnlessSending(context.modes)
			if (typeof rawParams !== 'object' || rawParams === null || Array.isArray(rawParams)) {
				throw new CommandError('params', 'parameters must be a JSON object') // valibot's object() accepts arrays
			}
			const parsed = v.safeParse(spec.params, rawParams)
			if (!parsed.success) throw new CommandError('params', parsed.issues.map((issue) => issue.message).join('; '))
			return spec.run(context, parsed.output)
		},
	}
}
