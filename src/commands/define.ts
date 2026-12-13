import * as v from 'valibot'
import type { Session } from '../wa/session'

export class ParamsError extends Error {}

export interface CommandContext {
	readonly session: Session
}

export interface CommandSpec<Schema extends v.GenericSchema, Result> {
	readonly params: Schema
	run(context: CommandContext, params: v.InferOutput<Schema>): Promise<Result>
}

export interface Command {
	readonly params: v.GenericSchema
	execute(context: CommandContext, rawParams: unknown): Promise<unknown>
}

function describeIssues(issues: readonly v.BaseIssue<unknown>[]): string {
	return issues.map((issue) => issue.message).join('; ')
}

export function defineCommand<Schema extends v.GenericSchema, Result>(spec: CommandSpec<Schema, Result>): Command {
	return {
		params: spec.params,
		execute: async (context, rawParams) => {
			const parsed = v.safeParse(spec.params, rawParams)
			if (!parsed.success) throw new ParamsError(describeIssues(parsed.issues))
			return spec.run(context, parsed.output)
		},
	}
}
