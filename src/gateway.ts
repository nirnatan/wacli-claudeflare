import { Account } from './account'
import type { CommandFailureCode } from './commands/define'
import { isCommandName } from './commands/registry'

export { Account }

const BAILEYS_VERSION = '7.0.0-rc14'
const ACCOUNT_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/
const COMMAND_ROUTE = /^\/v1\/accounts\/([^/]+)\/commands\/([^/]+)$/
const encoder = new TextEncoder()
const HTTP_STATUS: Record<CommandFailureCode, number> = { params: 400, conflict: 409, upstream: 502, timeout: 504, internal: 500 }

async function digest(value: string): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))
}

// Hashing first makes both inputs the same length, so the comparison leaks nothing about the token.
async function tokenMatches(presented: string, expected: string): Promise<boolean> {
	const [a, b] = await Promise.all([digest(presented), digest(expected)])
	return crypto.subtle.timingSafeEqual(a, b)
}

function bearerToken(request: Request): string {
	const match = /^Bearer (.+)$/.exec(request.headers.get('Authorization') ?? '')
	return match?.[1] ?? ''
}

function parseBody(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
	if (text.trim() === '') return { ok: true, value: {} }
	try {
		return { ok: true, value: JSON.parse(text) }
	} catch {
		return { ok: false, error: 'body must be valid JSON' }
	}
}

export default {
	async fetch(request, env): Promise<Response> {
		if (!env.API_TOKEN) return Response.json({ error: 'server misconfigured' }, { status: 500 })
		if (!(await tokenMatches(bearerToken(request), env.API_TOKEN))) {
			return Response.json({ error: 'unauthorized' }, { status: 401 })
		}

		const { pathname } = new URL(request.url)
		if (request.method === 'GET' && pathname === '/v1/version') {
			return Response.json({ name: 'wacli-claudeflare', baileys: BAILEYS_VERSION })
		}
		if (request.method === 'GET' && pathname === '/internal/handshake') {
			const result = await env.ACCOUNT.getByName('default').handshake()
			return Response.json(result, { status: result.ok ? 200 : 502 })
		}
		const route = request.method === 'POST' ? COMMAND_ROUTE.exec(pathname) : null
		const [, account, name] = route ?? []
		if (account !== undefined && name !== undefined && ACCOUNT_NAME.test(account) && isCommandName(name)) {
			const params = parseBody(await request.text())
			if (!params.ok) return Response.json({ error: params.error }, { status: 400 })
			const result = await env.ACCOUNT.getByName(account).execute(name, params.value)
			return result.ok ? Response.json(result.value) : Response.json({ error: result.error }, { status: HTTP_STATUS[result.code] })
		}
		return Response.json({ error: 'not found' }, { status: 404 })
	},
} satisfies ExportedHandler<Env>
