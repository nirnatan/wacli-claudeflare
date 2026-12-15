import { log, unexpectedLine } from './log' // first, so its console guard is in place before any dependency loads
import { Account } from './account'
import { apiRouter } from './api/router'
import { runCommand } from './commands/run'
import { DEFAULT_ACCOUNT } from './account-name'
import { readServiceMode } from './service-mode'
import { bearerScopes, describeAuth, holdsASecret, readAuth, secretsOf } from './auth'
import { errorResponse, tokenMatches } from './http'
import { handleUi } from './ui/handler'
import { describeError } from './wa/errors'

export { Account }

const BAILEYS_VERSION = '7.0.0-rc14'

function bearerToken(request: Request): string {
	const match = /^Bearer (.+)$/.exec(request.headers.get('Authorization') ?? '')
	return match?.[1] ?? ''
}

const UNAUTHORIZED = 'a valid bearer token is required'

async function serveApi(request: Request, env: Env, pathname: string): Promise<Response> {
	const { api } = secretsOf(env)
	if (!api) return errorResponse('internal', 'server misconfigured')
	const bearer = bearerToken(request)
	const auth = readAuth(env)

	if (request.method === 'GET' && pathname === '/v1/version') {
		if (!(await holdsASecret(env, bearer))) return errorResponse('unauthorized', UNAUTHORIZED) // either secret, so the owner can read what a misconfiguration is
		const { mode, unrecognized } = readServiceMode(env)
		return Response.json({ name: 'wacli-claudeflare', baileys: BAILEYS_VERSION, mode, unrecognizedMode: unrecognized, auth: describeAuth(auth) })
	}
	if (request.method === 'GET' && pathname === '/internal/handshake') {
		if (!(await tokenMatches(bearer, api))) return errorResponse('unauthorized', UNAUTHORIZED) // the owner's secret only: the agent's token has no use for a diagnostic that opens a connection
		const result = await env.ACCOUNT.getByName(DEFAULT_ACCOUNT).handshake()
		return Response.json(result, { status: result.ok && result.pairingKey.ok ? 200 : 502 })
	}
	if (auth.mode === 'misconfigured') {
		if (!(await holdsASecret(env, bearer))) return errorResponse('unauthorized', UNAUTHORIZED) // what every deploy answers a stranger
		return errorResponse('internal', 'server misconfigured: the agent token is not usable, so no bearer token is accepted; GET /v1/version says why')
	}
	const scopes = await bearerScopes(env, bearer)
	if (scopes.length === 0) return errorResponse('unauthorized', UNAUTHORIZED)
	return apiRouter(request, (account, name, params) => runCommand(env, account, name, params, scopes))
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
