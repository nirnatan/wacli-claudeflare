import { ACCOUNT_NAME, DEFAULT_ACCOUNT } from '../account-name'
import type { CommandFailure } from '../commands/define'
import type { CommandName, CommandOutput, CommandResult } from '../commands/registry'
import { readServiceMode } from '../service-mode'
import type { ServiceModeSetting } from '../service-mode'
import { HTTP_STATUS, tokenMatches } from '../http'
import { log, pageLine } from '../log'
import { describeError } from '../wa/errors'
import type { StatusResult } from '../wa/session'
import type { Markup } from './html'
import { accountPath } from './paths'
import type { AccountAction } from './paths'
import { clearedSession, hasSession, issueSession } from './session-cookie'
import { accountPage, connectPage, failurePage, invalidAccountPage, logoutPage, noticePage, signInPage } from './views'

const SECURITY_HEADERS = {
	'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
	'Cache-Control': 'no-store',
	'Referrer-Policy': 'same-origin',
	'X-Content-Type-Options': 'nosniff',
}

interface Context {
	readonly env: Env
	readonly mode: ServiceModeSetting
	readonly account: string // the validated name from the path; empty on routes without one
	readonly form: URLSearchParams
	readonly query: URLSearchParams
	readonly signedIn: boolean
	readonly now: number
}

interface Route {
	readonly method: 'GET' | 'POST'
	readonly pattern: RegExp
	readonly access: 'public' | 'session'
	readonly handle: (context: Context) => Response | Promise<Response>
}

const reply = (status: number, body: Markup): Response => new Response(body.text, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } })

function redirect(location: string, cookie?: string): Response {
	const headers = new Headers({ Location: location })
	if (cookie !== undefined) headers.set('Set-Cookie', cookie)
	return new Response(null, { status: 303, headers })
}

const runCommand = <N extends CommandName>(env: Env, account: string, name: N, params: unknown): Promise<CommandResult<N>> =>
	env.ACCOUNT.getByName(account).execute(name, params) as Promise<CommandResult<N>> // the RPC stub's type drops execute's type parameter

const commandFailed = (account: string, { code, error }: CommandFailure): Response => reply(HTTP_STATUS[code], failurePage(account, code, error))

function onCommand<N extends CommandName>(
	name: N,
	params: (form: URLSearchParams) => unknown, // raw form input: the command's schema is the validation
	render: (context: Context, value: CommandOutput<N>) => Response | Promise<Response>,
	failed: (context: Context, failure: CommandFailure) => Response | Promise<Response> = (context, failure) => commandFailed(context.account, failure),
): Route['handle'] {
	return async (context) => {
		const result = await runCommand(context.env, context.account, name, params(context.form))
		return result.ok ? render(context, result.value) : failed(context, result)
	}
}

// Only a pairing the phone has not accepted is cancelled, so a stale page cannot log out a device that just linked.
async function cancelPairing({ env, account }: Context, status: StatusResult): Promise<Response> {
	if (!('pairing' in status) || status.pairing.stage === 'linking') return redirect(accountPath(account))
	const ended = await runCommand(env, account, 'auth.logout', {})
	return ended.ok ? redirect(accountPath(account)) : commandFailed(account, ended)
}

async function startFailed(context: Context, failure: CommandFailure): Promise<Response> {
	if (failure.code !== 'params') return commandFailed(context.account, failure)
	const status = await runCommand(context.env, context.account, 'auth.status', {})
	if (!status.ok) return commandFailed(context.account, status)
	return reply(400, accountPage(context.account, status.value, context.mode, { error: failure.error, phone: context.form.get('phone') ?? '' }))
}

const accountPattern = (action?: AccountAction): RegExp => new RegExp(`^${accountPath('([^/]+)', action)}$`)

const ROUTES: Route[] = [
	{
		method: 'GET',
		pattern: /^\/ui$/,
		access: 'public',
		handle: ({ signedIn }) => (signedIn ? redirect(accountPath(DEFAULT_ACCOUNT)) : reply(200, signInPage())),
	},
	{
		method: 'POST',
		pattern: /^\/ui\/login$/,
		access: 'public',
		handle: async ({ env, form, now }) =>
			(await tokenMatches(form.get('token') ?? '', env.API_TOKEN))
				? redirect(accountPath(DEFAULT_ACCOUNT), await issueSession(env.API_TOKEN, now))
				: reply(401, signInPage('That token was not accepted.')),
	},
	{ method: 'POST', pattern: /^\/ui\/logout-session$/, access: 'public', handle: () => redirect('/ui', clearedSession) },
	{
		method: 'GET',
		pattern: /^\/ui\/accounts$/,
		access: 'session',
		handle: ({ query }) => {
			const account = query.get('account') ?? ''
			return ACCOUNT_NAME.test(account) ? redirect(accountPath(account)) : reply(400, invalidAccountPage(account))
		},
	},
	{
		method: 'GET',
		pattern: accountPattern(),
		access: 'session',
		handle: onCommand('auth.status', () => ({}), ({ account, mode }, status) => reply(200, accountPage(account, status, mode))),
	},
	{
		method: 'POST',
		pattern: accountPattern('start'),
		access: 'session',
		handle: onCommand('auth.start', (form) => Object.fromEntries(form), ({ account }) => redirect(accountPath(account)), startFailed),
	},
	{
		method: 'POST',
		pattern: accountPattern('cancel'),
		access: 'session',
		handle: onCommand('auth.status', () => ({}), cancelPairing),
	},
	{
		method: 'POST',
		pattern: accountPattern('logout'),
		access: 'session',
		handle: onCommand('auth.logout', (form) => ({ force: form.has('force') }), ({ account }, { unlink }) => reply(200, logoutPage(account, unlink))),
	},
	{
		method: 'POST',
		pattern: accountPattern('connect'),
		access: 'session',
		handle: onCommand('auth.status', () => ({ connect: true }), ({ account }, status) => reply(200, connectPage(account, status))),
	},
]

// A page cannot set Sec-Fetch-Site, so it decides when present; a browser may send Origin: null beside it.
function sameOrigin(request: Request, origin: string): boolean {
	const site = request.headers.get('Sec-Fetch-Site')
	const claimed = request.headers.get('Origin')
	if (site === null) return claimed === origin
	return site === 'same-origin' && (claimed === null || claimed === 'null' || claimed === origin)
}

async function respond(request: Request, env: Env): Promise<Response> {
	if (!env.API_TOKEN) return reply(500, noticePage({ title: 'Server misconfigured', text: 'The API token is not set on this Worker.', signedIn: false }))
	const url = new URL(request.url)
	const route = ROUTES.find(({ method, pattern }) => method === request.method && pattern.test(url.pathname))
	if (!route) return reply(404, noticePage({ title: 'Not found', text: 'There is no such page.', signedIn: false }))
	const posting = request.method === 'POST'
	if (posting && !sameOrigin(request, url.origin)) return reply(403, noticePage({ title: 'Forbidden', text: 'This request did not come from this site.', signedIn: false }))

	const now = Date.now()
	const signedIn = await hasSession(request, env.API_TOKEN, now)
	if (route.access === 'session' && !signedIn) return reply(401, signInPage('Sign in to continue.'))
	const account = route.pattern.exec(url.pathname)?.[1] ?? ''
	if (account !== '' && !ACCOUNT_NAME.test(account)) return reply(400, invalidAccountPage(account))
	const form = new URLSearchParams(posting ? await request.text() : '')
	return route.handle({ env, mode: readServiceMode(env), account, form, query: url.searchParams, signedIn, now })
}

/** Every /ui response passes here, so each one carries the security headers and no error escapes as a bare 500. */
export async function handleUi(request: Request, env: Env): Promise<Response> {
	let response: Response
	try {
		response = await respond(request, env)
	} catch (err) {
		log(pageLine(describeError(err)))
		response = reply(500, noticePage({ title: 'Something went wrong', text: 'The server could not finish this request. Try again in a minute.', signedIn: false }))
	}
	for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.headers.set(name, value)
	return response
}
