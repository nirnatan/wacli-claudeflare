import * as v from 'valibot'
import { withQrSvg } from '../ui/qr'
import type { DrawnStatus } from '../ui/qr'
import type { StatusResult } from '../wa/session'
import type { SyncStatus } from '../wa/sync'
import type { StartInput } from '../wa/session'
import { CommandError, defineCommand, paramsOf } from './define'

export const phone = v.pipe(
	v.string('phone must be a string'),
	v.transform((typed) => typed.replace(/[\s().-]/g, '').replace(/^\+/, '')), // separators people type: +972 (50) 123-4567
	v.regex(/^[0-9]{7,15}$/, 'phone must be 7 to 15 digits with the country code'),
)

const startParams = v.variant(
	'method',
	[paramsOf({ method: v.literal('qr') }), paramsOf({ method: v.literal('code'), phone })],
	'method must be "qr" or "code"',
) satisfies v.GenericSchema<unknown, StartInput>

export const authCommands = {
	'auth.start': defineCommand({
		effect: 'session',
		params: startParams,
		run: ({ session }, input) => session.start(input),
	}),
	'auth.status': defineCommand({
		effect: 'session',
		scope: 'read', // an agent checks where the account stands; connecting is not reading, so `connect` asks for admin below
		params: paramsOf({
			connect: v.optional(v.boolean('connect must be a boolean'), false),
			drawQr: v.optional(v.boolean('drawQr must be a boolean'), false), // for the pairing page only: GET /status leaves it out, and API clients draw from the text
		}),
		run: async ({ session, sync, scopes }, { connect, drawQr }): Promise<(StatusResult | DrawnStatus) & { sync: SyncStatus }> => {
			if (connect && !scopes.has('admin')) throw new CommandError('forbidden', 'this token cannot open a connection; use the pages')
			const status = await session.status({ connect })
			return { ...(drawQr ? withQrSvg(status) : status), sync: sync.status() } // the schedule, the last run and the day's budget, beside the session
		},
	}),
	'auth.cancel': defineCommand({
		effect: 'session',
		params: paramsOf({}),
		run: ({ session }) => Promise.resolve(session.cancel()),
	}),
	'auth.logout': defineCommand({
		effect: 'session',
		params: paramsOf({ force: v.optional(v.boolean('force must be a boolean'), false) }),
		run: ({ session }, { force }) => session.logout({ force }),
	}),
}
