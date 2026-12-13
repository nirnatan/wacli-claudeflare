import type { StartInput } from '../wa/session'
import { defineCommand, ParseError } from './registry'
import type { Command } from './registry'

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value)

function requireObject(params: unknown): Record<string, unknown> {
	if (!isRecord(params)) throw new ParseError('body must be a JSON object')
	return params
}

const startParams = (params: unknown): StartInput => {
	const body = requireObject(params)
	if (body.method === 'qr') return { method: 'qr' }
	if (body.method === 'code') {
		if (typeof body.phone !== 'string' || !/^[0-9]{7,15}$/.test(body.phone)) {
			throw new ParseError('phone must be 7 to 15 digits, with no + or spaces')
		}
		return { method: 'code', phone: body.phone }
	}
	throw new ParseError('method must be "qr" or "code"')
}

export const authCommands: Record<string, Command> = {
	'auth.start': defineCommand({
		parse: startParams,
		run: (account, input) => account.session.start(input),
	}),
	'auth.status': defineCommand({
		parse: (params) => {
			const body = requireObject(params)
			if (body.connect !== undefined && typeof body.connect !== 'boolean') throw new ParseError('connect must be a boolean')
			return { connect: body.connect === true }
		},
		run: (account, { connect }) => account.session.status({ connect }),
	}),
	'auth.logout': defineCommand({
		parse: (params) => {
			requireObject(params)
			return {}
		},
		run: (account) => account.session.logout(),
	}),
}
