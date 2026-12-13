import * as v from 'valibot'
import type { Session } from '../wa/session'
import type { SessionErrorCode } from '../wa/errors'

export class ParamsError extends Error {}

export interface CommandContext {
	readonly session: Session
}

export type CommandFailureCode = 'params' | SessionErrorCode | 'internal'

export type CommandResult = { ok: true; value: object } | { ok: false; code: CommandFailureCode; error: string }

interface CommandSpec<Schema extends v.GenericSchema> {
	readonly params: Schema
	run(context: CommandContext, params: v.InferOutput<Schema>): Promise<object>
}

export interface Command {
	readonly params: v.GenericSchema
	execute(context: CommandContext, rawParams: unknown): Promise<object>
}

export function defineCommand<Schema extends v.GenericSchema>(spec: CommandSpec<Schema>): Command {
	return {
		params: spec.params,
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
