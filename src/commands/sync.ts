import * as v from 'valibot'
import { SessionError } from '../wa/errors'
import type { SyncFailure } from '../wa/sync'
import { CommandError, defineCommand } from './define'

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
		params: v.object({}),
		run: async ({ sync }) => {
			const report = await sync.run('command')
			if (!report.ok) throw failed(report.failure)
			return report.result
		},
	}),
}
