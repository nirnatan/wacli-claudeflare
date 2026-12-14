import type * as v from 'valibot'
import { isoTimeOrNull } from '../read/time'
import type { Synced } from '../read/types'
import { defineCommand } from './define'
import type { Command, CommandContext } from './define'

/** A command that only reads the store. Its result carries `syncedAt`, added here once for every read. */
export const defineRead = <Schema extends v.GenericSchema, Result extends object>(spec: {
	readonly params: Schema
	run(context: CommandContext, params: v.InferOutput<Schema>): Result
}): Command<Schema, Result & Synced> =>
	defineCommand({ effect: 'read', params: spec.params, run: (context, params) => ({ ...spec.run(context, params), syncedAt: isoTimeOrNull(context.sync.status().lastSuccessAt) }) })
