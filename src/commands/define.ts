import * as v from 'valibot'
import type { Session } from '../wa/session'
import type { SessionErrorCode } from '../wa/errors'

export class ParamsError extends Error {}

export interface CommandContext {
	readonly session: Session
}

export type CommandFailureCode = 'params' | SessionErrorCode | 'internal'

export type CommandFailure = { ok: false; code: CommandFailureCode; error: string }

export interface Command<Schema extends v.GenericSchema = v.GenericSchema, Result extends object = object> {
	readonly params: Schema
	execute(context: CommandContext, rawParams: unknown): Promise<Result>
}

export function defineCommand<Schema extends v.GenericSchema, Result extends object>(spec: {
	readonly params: Schema
	run(context: CommandContext, params: v.InferOutput<Schema>): Promise<Result>
}): Command<Schema, Result> {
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
