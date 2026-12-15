import type * as v from 'valibot'
import { isoTimeOrNull } from '../read/time'
import type { Synced } from '../read/types'
import { defineCommand } from './define'
import type { Command, CommandContext } from './define'

/** Said by every read command after its own description. */
const READ_NOTE =
	'Reads only what the service has stored: `syncedAt` says when it last synced from WhatsApp, and the `sync` command (POST /sync) syncs now. A chat or message id can be reused after a deletion, so do not keep one for long and act on it later.'

/** A command that only reads the store. Its result carries `syncedAt`, added here once for every read, and its description is required. */
export const defineRead = <Schema extends v.GenericSchema, Result extends object>(spec: {
	readonly tool?: string
	readonly description: string
	readonly params: Schema
	run(context: CommandContext, params: v.InferOutput<Schema>): Result
}): Command<Schema, Result & Synced> =>
	defineCommand({ effect: 'read', tool: spec.tool, description: `${spec.description} ${READ_NOTE}`, params: spec.params, run: (context, params) => ({ ...spec.run(context, params), syncedAt: isoTimeOrNull(context.sync.status().lastSuccessAt) }) })
