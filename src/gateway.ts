import { Account } from './account'
import { isCommandName } from './commands/registry'
import { ACCOUNT_NAME, DEFAULT_ACCOUNT } from './account-name'
import { readServiceMode } from './service-mode'
import { HTTP_STATUS, tokenMatches } from './http'
import { handleUi } from './ui/handler'

export { Account }

const BAILEYS_VERSION = '7.0.0-rc14'
const COMMAND_ROUTE = /^\/v1\/accounts\/([^/]+)\/commands\/([^/]+)$/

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
		const { pathname } = new URL(request.url)
		if (pathname === '/ui' || pathname.startsWith('/ui/')) return handleUi(request, env)

		if (!env.API_TOKEN) return Response.json({ error: 'server misconfigured' }, { status: 500 })
		if (!(await tokenMatches(bearerToken(request), env.API_TOKEN))) {
			return Response.json({ error: 'unauthorized' }, { status: 401 })
		}

		if (request.method === 'GET' && pathname === '/v1/version') {
			const { mode, unrecognized } = readServiceMode(env)
			return Response.json({ name: 'wacli-claudeflare', baileys: BAILEYS_VERSION, mode, unrecognizedMode: unrecognized })
		}
		if (request.method === 'GET' && pathname === '/internal/handshake') {
			const result = await env.ACCOUNT.getByName(DEFAULT_ACCOUNT).handshake()
			return Response.json(result, { status: result.ok && result.pairingKey.ok ? 200 : 502 })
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
