import { log, unexpectedLine } from './log' // first, so its console guard is in place before any dependency loads
import { Account } from './account'
import { apiRouter } from './api/router'
import { runCommand } from './commands/run'
import { DEFAULT_ACCOUNT } from './account-name'
import { readServiceMode } from './service-mode'
import { errorResponse, tokenMatches } from './http'
import { handleUi } from './ui/handler'
import { describeError } from './wa/errors'

export { Account }

const BAILEYS_VERSION = '7.0.0-rc14'

function bearerToken(request: Request): string {
	const match = /^Bearer (.+)$/.exec(request.headers.get('Authorization') ?? '')
	return match?.[1] ?? ''
}

async function serveApi(request: Request, env: Env, pathname: string): Promise<Response> {
	if (!env.API_TOKEN) return errorResponse('internal', 'server misconfigured')
	if (!(await tokenMatches(bearerToken(request), env.API_TOKEN))) return errorResponse('unauthorized', 'a valid bearer token is required')

	if (request.method === 'GET' && pathname === '/v1/version') {
		const { mode, unrecognized } = readServiceMode(env)
		return Response.json({ name: 'wacli-claudeflare', baileys: BAILEYS_VERSION, mode, unrecognizedMode: unrecognized })
	}
	if (request.method === 'GET' && pathname === '/internal/handshake') {
		const result = await env.ACCOUNT.getByName(DEFAULT_ACCOUNT).handshake()
		return Response.json(result, { status: result.ok && result.pairingKey.ok ? 200 : 502 })
	}
	return apiRouter(request, (account, name, params) => runCommand(env, account, name, params))
}

export default {
	async fetch(request, env): Promise<Response> {
		const { pathname } = new URL(request.url)
		if (pathname === '/ui' || pathname.startsWith('/ui/')) return handleUi(request, env)
		if (pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) return new Response(null, { status: 302, headers: { Location: '/ui' } }) // a browser opening the bare address
		try {
			return await serveApi(request, env, pathname)
		} catch (err) {
			log(unexpectedLine('api', describeError(err))) // every other path is the API, so no error escapes as a bare 500 outside the one error shape
			return errorResponse('internal', 'internal error')
		}
	},
} satisfies ExportedHandler<Env>
