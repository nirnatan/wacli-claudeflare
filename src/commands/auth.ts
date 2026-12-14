import * as v from 'valibot'
import type { StartInput } from '../wa/session'
import { defineCommand } from './define'
import { flag } from './params'

const phone = v.pipe(
	v.string('phone must be a string'),
	v.transform((typed) => typed.replace(/[\s().-]/g, '').replace(/^\+/, '')), // separators people type: +972 (50) 123-4567
	v.regex(/^[0-9]{7,15}$/, 'phone must be 7 to 15 digits with the country code'),
)

const startParams = v.variant(
	'method',
	[v.object({ method: v.literal('qr') }), v.object({ method: v.literal('code'), phone })],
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
		params: v.object({ connect: v.optional(v.boolean('connect must be a boolean'), false) }),
		run: ({ session }, { connect }) => session.status({ connect }),
	}),
	'auth.cancel': defineCommand({
		effect: 'session',
		params: v.object({}),
		run: ({ session }) => Promise.resolve(session.cancel()), // synchronous, so nothing can change between its check and its cancel
	}),
	'auth.logout': defineCommand({
		effect: 'session',
		params: v.object({ force: flag('force must be true or false') }),
		run: ({ session }, { force }) => session.logout({ force }),
	}),
}
