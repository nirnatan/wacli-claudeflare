import { SessionError } from '../wa/errors'
import type { SyncFailure } from '../wa/sync'
import { SYNC_TIMING } from '../wa/sync-run'
import { CommandError, defineCommand, paramsOf } from './define'

/** A failed run becomes the error its caller sees: the run has already written `sync_state` and its log line. */
function failed({ code, message, retryAfterSeconds }: SyncFailure): Error {
	if (code === 'budget') return new CommandError('budget', message, retryAfterSeconds)
	if (code === 'internal') return new Error(message) // an unexpected throw: the caller sees "internal error", the log line the message
	return new SessionError(code, message)
}

export const syncCommands = {
	// `fetch`, so read-only mode allows it: a service that never syncs has nothing to read. Every run still makes WhatsApp tell senders their messages were delivered.
	sync: defineCommand({
		effect: 'fetch',
		tool: 'sync',
		description: `Connects to WhatsApp, stores what arrived since the last run, and disconnects; a run takes a few seconds, and the service also runs one on its own schedule (\`nextSyncAt\`). Called within ${SYNC_TIMING.commandCooldownMs / 60_000} minutes of the end of a sync you asked for that ended with \`outcome: "ok"\`, it runs nothing and answers \`outcome: "held"\` with \`lastRunEndedAt\`, when that sync ended, and \`retryAfterMs\`, how long until a sync can run again: the stored messages are as fresh as that sync, so read them. A scheduled run never holds a call. Each run tells senders that their messages were delivered.`,
		params: paramsOf({}),
		run: async ({ sync }) => {
			const report = await sync.run('command')
			if (!report.ok) throw failed(report.failure)
			return report.result
		},
	}),
}
