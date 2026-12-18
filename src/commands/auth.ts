import * as v from 'valibot'
import type { ServiceMode } from '../mode-store'
import { apiKeyStatuses } from '../api-key'
import { pageAuthStatus } from '../page-auth'
import { chatViews } from '../read/chats'
import { canSendTo } from '../send-policy'
import { listChats } from '../store/chats'
import type { Sql } from '../db/sql'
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

const PICKABLE_CHATS = 50

/** The chats the page offers to add to a key's list: the most recent people and groups, never newsletters or status. Read only when some key has a list. */
function pickableChats(sql: Sql, keys: readonly { send: string }[]): { id: string; jid: string; name: string | null; kind: string }[] {
	if (!keys.some((key) => key.send === 'listed')) return []
	const rows = listChats(sql, { after: null, limit: 100 }).items.filter((row) => canSendTo(row.jid)).slice(0, PICKABLE_CHATS)
	return chatViews(sql, rows).map(({ id, jid, name, kind }) => ({ id, jid, name, kind })) // the JID rides in the form: adding a chat names the chat by both, as a send does
}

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
		run: async ({ session, sync, sql, apiToken, modes }, { connect, drawQr }): Promise<(StatusResult | DrawnStatus) & { serviceMode: ServiceMode; sync: SyncStatus; apiKeys: ReturnType<typeof apiKeyStatuses>; pickableChats: ReturnType<typeof pickableChats>; pageAuth: Awaited<ReturnType<typeof pageAuthStatus>> }> => {
			const status = await session.status({ connect })
			const apiKeys = apiKeyStatuses(sql)
			return { ...(drawQr ? withQrSvg(status) : status), serviceMode: modes.mode, sync: sync.status(), apiKeys, pickableChats: pickableChats(sql, apiKeys), pageAuth: await pageAuthStatus(sql, apiToken) } // the schedule, the last run and the day's budget, and this object's keys and page sign-in (only the default account's are the deployment's), beside the session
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
