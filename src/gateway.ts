import { log, unexpectedLine } from './log' // first, so its console guard is in place before any dependency loads
import { Account } from './account'
import { AuthLookupFailed } from './deployment-auth'
import { apiRouter } from './api/router'
import { runCommand } from './commands/run'
import { ACCOUNT_NAME, DEFAULT_ACCOUNT } from './account-name'
import { readServiceMode } from './service-mode'
import { bearerCaller, describeSetting, holdsASecret, readAuth, readPages, secretsOf } from './auth'
import { errorResponse, tokenMatches } from './http'
import { serveMcp } from './mcp/serve'
import { BUILD_HEADER, servePublic } from './public'
import { CLI_BUILD } from './gen/cli-bundle'
import { handleUi } from './ui/handler'
import { describeError } from './wa/errors'

export { Account }

const BAILEYS_VERSION = '7.0.0-rc14'

function bearerToken(request: Request): string {
	const match = /^Bearer (.+)$/.exec(request.headers.get('Authorization') ?? '')
	return match?.[1] ?? ''
}

const UNAUTHORIZED = 'a valid bearer token is required'
const MCP_PATH = /^\/v1\/accounts\/([^/]+)\/mcp$/

/** The 401 of the account routes. On the MCP endpoint it names the scheme and no authorization server (`resource_metadata`), so a client holding a static token has no OAuth flow to start. */
function unauthorized(pathname: string): Response {
	const response = errorResponse('unauthorized', UNAUTHORIZED)
	if (MCP_PATH.test(pathname)) response.headers.set('WWW-Authenticate', 'Bearer')
	return response
}

async function serveApi(request: Request, env: Env, pathname: string): Promise<Response> {
	const { api } = secretsOf(env)
	if (!api) return errorResponse('internal', 'server misconfigured')
	const bearer = bearerToken(request)
	const auth = readAuth(env)

	if (request.method === 'GET' && pathname === '/v1/version') {
		if (!(await holdsASecret(env, bearer))) return errorResponse('unauthorized', UNAUTHORIZED) // either secret, so the owner can read what a misconfiguration is
		const { mode, unrecognized } = readServiceMode(env)
		return Response.json({ name: 'wacli-claudeflare', baileys: BAILEYS_VERSION, mode, unrecognizedMode: unrecognized, auth: describeSetting(auth), pages: describeSetting(readPages(env)) })
	}
	if (request.method === 'GET' && pathname === '/internal/handshake') {
		if (!(await tokenMatches(bearer, api))) return errorResponse('unauthorized', UNAUTHORIZED) // the owner's secret only: the agent's token has no use for a diagnostic that opens a connection
		const result = await env.ACCOUNT.getByName(DEFAULT_ACCOUNT).handshake()
		return Response.json(result, { status: result.ok && result.pairingKey.ok ? 200 : 502 })
	}
	if (auth.mode === 'misconfigured') {
		if (!(await holdsASecret(env, bearer))) return unauthorized(pathname) // what every deploy answers a stranger
		return errorResponse('internal', 'server misconfigured: the agent token is not usable, so no bearer token is accepted; GET /v1/version says why')
	}
	const caller = await bearerCaller(env, bearer)
	if (caller.scopes.length === 0) return unauthorized(pathname)
	const mcp = MCP_PATH.exec(pathname)
	if (mcp) {
		const account = mcp[1] as string // the pattern has the one group
		if (!ACCOUNT_NAME.test(account)) return errorResponse('not_found', 'there is no such route')
		return serveMcp(request, env, account, caller)
	}
	const answer = await apiRouter(request, (account, name, params) => runCommand(env, account, name, params, caller))
	answer.headers.set(BUILD_HEADER, CLI_BUILD) // so a wa that is not the one this service serves can say so, with no request of its own
	return answer
}

export default {
	async fetch(request, env): Promise<Response> {
		const { pathname } = new URL(request.url)
		if (pathname === '/ui' || pathname.startsWith('/ui/')) return handleUi(request, env)
		const published = servePublic(request, pathname)
		if (published) return published
		if (pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) return new Response(null, { status: 302, headers: { Location: '/ui' } }) // a browser opening the bare address
		try {
			return await serveApi(request, env, pathname)
		} catch (err) {
			if (err instanceof AuthLookupFailed) return errorResponse('internal', err.message) // logged once when the lookup failed
			log(unexpectedLine('api', describeError(err))) // every other path is the API, so no error escapes as a bare 500 outside the one error shape
			return errorResponse('internal', 'internal error')
		}
	},
} satisfies ExportedHandler<Env>
