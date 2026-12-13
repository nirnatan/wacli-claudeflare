import * as v from 'valibot'
import type { Session } from '../wa/session'
import type { ServiceMode } from '../service-mode'
import type { SessionErrorCode } from '../wa/errors'

export class ParamsError extends Error {}

export class ForbiddenError extends Error {}

/**
 * What a command does, which decides whether read-only mode allows it. Classify a new command by the first line that fits:
 *
 * - `outbound`: does something on WhatsApp that another person or the owner's other devices can see. That is sending a message, media, a reaction or a poll;
 *   editing or deleting a message; marking a chat read (it sends read receipts); typing and presence; group, profile and block changes;
 *   and archive, pin and mute (they sync to the owner's other devices). Refused in read-only mode.
 * - `session`: manages the link itself: pairing, logout, checking the connection. Allowed in both modes.
 * - `local`: changes data kept in this service only, such as a contact tag that never leaves it.
 * - `read`: only reads local data.
 */
export type CommandEffect = 'read' | 'local' | 'session' | 'outbound'

/** Pure: the whole read-only rule. */
export const permitted = (mode: ServiceMode, effect: CommandEffect): boolean => mode === 'read-send' || effect !== 'outbound'

export interface CommandContext {
	readonly session: Session
}

export type CommandFailureCode = 'params' | 'forbidden' | SessionErrorCode | 'internal'

export type CommandFailure = { ok: false; code: CommandFailureCode; error: string }

export interface Command<Schema extends v.GenericSchema = v.GenericSchema, Result extends object = object> {
	readonly params: Schema
	readonly effect: CommandEffect
	execute(context: CommandContext, rawParams: unknown): Promise<Result>
}

export function defineCommand<Schema extends v.GenericSchema, Result extends object>(spec: {
	readonly effect: CommandEffect
	readonly params: Schema
	run(context: CommandContext, params: v.InferOutput<Schema>): Promise<Result>
}): Command<Schema, Result> {
	return {
		params: spec.params,
		effect: spec.effect,
		execute: async (context, rawParams) => {
			if (typeof rawParams !== 'object' || rawParams === null || Array.isArray(rawParams)) {
				throw new ParamsError('parameters must be a JSON object') // valibot's object() accepts arrays
			}
			const parsed = v.safeParse(spec.params, rawParams)
			if (!parsed.success) throw new ParamsError(parsed.issues.map((issue) => issue.message).join('; '))
			return spec.run(context, parsed.output)
		},
	}
}

/** The single enforcement point: refuses before the command sees its parameters, so a refused command reports `forbidden` whatever it was sent. */
export async function executeInMode<Schema extends v.GenericSchema, Result extends object>(
	mode: ServiceMode,
	command: Command<Schema, Result>,
	context: CommandContext,
	rawParams: unknown,
): Promise<Result> {
	if (!permitted(mode, command.effect)) {
		throw new ForbiddenError('this service is in read-only mode, so it cannot do this on WhatsApp; the mode is a deploy setting (SERVICE_MODE), not something a caller can change')
	}
	return command.execute(context, rawParams)
}
