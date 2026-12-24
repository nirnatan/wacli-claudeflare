import * as v from 'valibot'
import { isoTimeOrNull } from '../read/time'
import type { IsoTime } from '../read/types'
import { SessionError } from '../wa/errors'
import { MAX_INTERVAL_MINUTES } from '../wa/sync-interval'
import type { SyncCounters } from '../wa/intake'
import type { SyncFailure, SyncHeld, SyncRan, SyncResult } from '../wa/sync'
import { SYNC_TIMING } from '../wa/sync-run'
import { CommandError, defineCommand, paramsOf } from './define'

/** A failed run becomes the error its caller sees: the run has already written `sync_state` and its log line. */
function failed({ code, message, retryAfterSeconds }: SyncFailure): Error {
	if (code === 'budget') return new CommandError('budget', message, retryAfterSeconds)
	if (code === 'internal') return new Error(message) // an unexpected throw: the caller sees "internal error", the log line the message
	return new SessionError(code, message)
}

/** What a caller reads of a run: the runner's numbers with every time as an ISO string, the one form every answer uses. The runner, `sync_state`, the alarm and the log line keep milliseconds. */
export type SyncRanAnswer = Omit<SyncRan, 'newestMessageAt' | 'nextSyncAt' | 'counters'> & {
	newestMessageAt: IsoTime | null
	nextSyncAt: IsoTime | null
	counters: Omit<SyncCounters, 'newestMessageAt'> & { newestMessageAt: IsoTime | null }
}

export type SyncAnswer = SyncRanAnswer | SyncHeld

export function answerOf(result: SyncResult): SyncAnswer {
	if (result.outcome === 'held') return result
	return { ...result, newestMessageAt: isoTimeOrNull(result.newestMessageAt), nextSyncAt: isoTimeOrNull(result.nextSyncAt), counters: { ...result.counters, newestMessageAt: isoTimeOrNull(result.counters.newestMessageAt) } }
}

const BAD_MINUTES = `minutes must be a whole number from 1 to ${MAX_INTERVAL_MINUTES}, or empty for the default`

export const syncCommands = {
	// The owner's, from the account page: no route, tool or CLI subcommand, so an agent cannot change how often the service syncs.
	'sync.interval': defineCommand({
		effect: 'local',
		params: paramsOf({ minutes: v.nullable(v.pipe(v.number(BAD_MINUTES), v.integer(BAD_MINUTES), v.minValue(1, BAD_MINUTES), v.maxValue(MAX_INTERVAL_MINUTES, BAD_MINUTES))) }),
		run: async ({ sync }, { minutes }) => {
			await sync.chooseInterval(minutes)
			return { minutes }
		},
	}),
	// `fetch`, so read-only mode allows it: a service that never syncs has nothing to read. Every run still makes WhatsApp tell senders their messages were delivered.
	sync: defineCommand({
		effect: 'fetch',
		tool: 'sync',
		description: `Syncs WhatsApp now: connects, stores what arrived since the last sync, and disconnects, in a few seconds; the service also syncs on its own schedule (\`nextSyncAt\` in account_status). Within ${SYNC_TIMING.commandCooldownMs / 60_000} minutes of a sync you asked for that ended \`ok\`, it runs nothing and answers \`outcome: "held"\` with \`lastRunEndedAt\` and \`retryAfterMs\`, how long until a sync can run again: the stored messages are as fresh as that sync, so read them. Each sync tells senders their messages were delivered.`,
		params: paramsOf({}),
		run: async ({ sync }): Promise<SyncAnswer> => {
			const report = await sync.run('command')
			if (!report.ok) throw failed(report.failure)
			return answerOf(report.result)
		},
	}),
}
