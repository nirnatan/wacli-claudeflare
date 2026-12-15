import * as v from 'valibot'
import { withQrSvg } from '../ui/qr'
import type { DrawnStatus } from '../ui/qr'
import type { StatusResult } from '../wa/session'
import type { SyncStatus } from '../wa/sync'
import type { StartInput } from '../wa/session'
import { CommandError, defineCommand, paramsOf } from './define'

export const phone = v.pipe(
	v.string('phone must be a string'),
	v.description('A phone number with its country code. Spaces, dots, hyphens, parentheses and a leading plus are removed, and what is left must be 7 to 15 digits.'),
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
		tool: 'auth_status',
		scope: 'read', // an agent checks where the account stands; connecting is not reading, so `connect` asks for admin below
		description:
			'Where the account stands: whether it is paired, and the sync schedule, the last run and the day\'s budget. Pairing, unpairing and opening a connection are the owner\'s, done from the pages, and are not available here.',
		params: paramsOf({
			connect: v.optional(v.pipe(v.boolean('connect must be a boolean'), v.description('Opens a connection to WhatsApp. Only the owner may, from the pages: with this service\'s agent token it is always refused as forbidden. Leave it out.')), false),
			drawQr: v.optional(v.pipe(v.boolean('drawQr must be a boolean'), v.description('For the pairing page. Leave it out.')), false), // GET /status leaves it out, and API clients draw from the text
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
