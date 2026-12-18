import * as v from 'valibot'
import { apiKeyStatuses } from '../api-key'
import { pageAuthStatus } from '../page-auth'
import { withQrSvg } from '../ui/qr'
import type { DrawnStatus } from '../ui/qr'
import type { StatusResult } from '../wa/session'
import type { SyncStatus } from '../wa/sync'
import type { StartInput } from '../wa/session'
import { defineCommand, paramsOf } from './define'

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
		effect: 'session', // the pages' view: the pairing QR or code, the budget, the database size and the API keys; an agent reads `account.status`
		params: paramsOf({
			connect: v.optional(v.boolean('connect must be a boolean'), false),
			drawQr: v.optional(v.boolean('drawQr must be a boolean'), false),
		}),
		run: async ({ session, sync, sql, apiToken }, { connect, drawQr }): Promise<(StatusResult | DrawnStatus) & { sync: SyncStatus; apiKeys: ReturnType<typeof apiKeyStatuses>; pageAuth: Awaited<ReturnType<typeof pageAuthStatus>> }> => {
			const status = await session.status({ connect })
			return { ...(drawQr ? withQrSvg(status) : status), sync: sync.status(), apiKeys: apiKeyStatuses(sql), pageAuth: await pageAuthStatus(sql, apiToken) } // the schedule, the last run and the day's budget, and this object's keys and page sign-in (only the default account's are the deployment's), beside the session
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
