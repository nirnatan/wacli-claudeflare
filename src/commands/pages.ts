import * as v from 'valibot'
import { parsePages, PAGES_PROBLEM_TEXT } from '../auth'
import { checkPassword, clearAccess, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, saveAccess, savePassword } from '../page-auth'
import { CommandError, defineCommand, paramsOf } from './define'

const text = (name: string) => v.pipe(v.string(`${name} must be a string`), v.maxLength(512, `${name} is too long`))

/** How the pages sign in, kept in the default account's database; only the pages run these ("Auth" in AGENTS.md). */
export const pagesCommands = {
	'pages.password': defineCommand({
		effect: 'local',
		params: paramsOf({
			current: v.pipe(v.string('current must be a string'), v.maxLength(MAX_PASSWORD_LENGTH, 'current is too long')),
			next: v.pipe(
				v.string('next must be a string'),
				v.minLength(MIN_PASSWORD_LENGTH, `the new password must be at least ${MIN_PASSWORD_LENGTH} characters`),
				v.maxLength(MAX_PASSWORD_LENGTH, `the new password must be at most ${MAX_PASSWORD_LENGTH} characters`),
			),
		}),
		run: async ({ sql, throttle, apiToken }, { current, next }) => {
			const check = await checkPassword(sql, throttle, current, Date.now(), apiToken)
			if (check.outcome === 'wait') return { outcome: 'wait' as const, seconds: check.seconds }
			if (check.outcome !== 'ok') return { outcome: 'wrong' as const }
			return { outcome: 'changed' as const, secret: await savePassword(sql, apiToken, next, Date.now()) } // the secret goes to the page that signs this browser in again, and nowhere else
		},
	}),
	'pages.access.enable': defineCommand({
		effect: 'local',
		params: paramsOf({ team: text('team'), audience: text('audience'), emails: v.optional(text('emails'), '') }),
		run: async ({ sql, apiToken }, input) => {
			const setting = parsePages({ team: input.team, audience: input.audience, emails: input.emails })
			if (setting.mode !== 'access') throw new CommandError('params', setting.mode === 'password' ? PAGES_PROBLEM_TEXT['half-set'] : PAGES_PROBLEM_TEXT[setting.problem])
			await saveAccess(sql, apiToken, { team: input.team.trim(), audience: input.audience.trim(), emails: input.emails.trim() }, Date.now())
			return { enabled: true as const }
		},
	}),
	'pages.access.disable': defineCommand({
		effect: 'local',
		params: paramsOf({}),
		run: ({ sql }) => {
			clearAccess(sql)
			return { disabled: true as const }
		},
	}),
}
