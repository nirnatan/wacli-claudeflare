import { ACCOUNT_NAME, DEFAULT_ACCOUNT } from '../account-name'
import { forgetStoredKey } from '../api-key'
import type { CommandFailure } from '../commands/define'
import type { CommandName, CommandOutput } from '../commands/registry'
import { commandEntries } from '../commands/registry'
import { runCommand } from '../commands/run'
import { readAuth, readPages, secretsOf } from '../auth'
import type { AuthSetting } from '../auth'
import { ALL_SCOPES } from '../scopes'
import { readServiceMode } from '../service-mode'
import type { ServiceModeSetting } from '../service-mode'
import { HTTP_STATUS, tokenMatches } from '../http'
import { log, unexpectedLine } from '../log'
import { describeError } from '../wa/errors'
import type { Markup } from './html'
import { accountPath, keyPath } from './paths'
import type { AccountAction } from './paths'
import { passedAccess } from './access'
import { clearedSession, hasSession, issueSession } from './session-cookie'
import { accessRequiredPage, accountPage, connectPage, failurePage, invalidAccountPage, logoutPage, newKeyPage, noticePage, signInPage } from './views'
import type { KeyView, Via } from './views'

const SECURITY_HEADERS = {
	'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
	'Cache-Control': 'no-store',
	'Referrer-Policy': 'same-origin',
	'X-Content-Type-Options': 'nosniff',
}

interface Context {
	readonly env: Env
	readonly mode: ServiceModeSetting
	readonly auth: AuthSetting
	readonly via: Via // how the pages sign in on this deploy
	readonly account: string // the validated name from the path; empty on routes without one
	readonly origin: string
	readonly form: URLSearchParams
	readonly query: URLSearchParams
	readonly signedIn: boolean
	readonly now: number
}

export interface Route {
	readonly method: 'GET' | 'POST'
	readonly pattern: RegExp
	readonly access: 'public' | 'session'
	readonly only?: Via // the route exists only on a deploy whose pages sign in this way
	readonly handle: (context: Context) => Response | Promise<Response>
}

const reply = (status: number, body: Markup): Response => new Response(body.text, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } })

function redirect(location: string, cookie?: string): Response {
	const headers = new Headers({ Location: location })
	if (cookie !== undefined) headers.set('Set-Cookie', cookie)
	return new Response(null, { status: 303, headers })
}

const accessRefused = (): Response => reply(403, accessRequiredPage())

const commandFailed = ({ account, via }: Context, { code, error }: CommandFailure): Response => reply(HTTP_STATUS[code], failurePage(account, code, error, via))

function onCommand<N extends CommandName>(
	name: N,
	params: (form: URLSearchParams) => unknown, // raw form input: the command's schema is the validation
	render: (context: Context, value: CommandOutput<N>) => Response | Promise<Response>,
	failed: (context: Context, failure: CommandFailure) => Response | Promise<Response> = commandFailed,
): Route['handle'] {
	return async (context) => {
		const result = await runCommand(context.env, context.account, name, params(context.form), ALL_SCOPES) // the pages are the owner's, and carry every scope
		return result.ok ? render(context, result.value) : failed(context, result)
	}
}

// The phone accepted while the page was open: the account page shows where the pairing is now.
const cancelFailed = (context: Context, failure: CommandFailure): Response =>
	failure.code === 'conflict' ? redirect(accountPath(context.account)) : commandFailed(context, failure)

const ACCOUNT_PAGE_STATUS = { drawQr: true } // the account draws the QR, so the gateway stays inside its 10 ms of CPU

const SEND_COMMAND_EXISTS = commandEntries.some(([, command]) => command.effect === 'outbound')

/** The key lives in the default account, whichever account's page is open. */
async function keyView(context: Context): Promise<KeyView | CommandFailure> {
	const status = await runCommand(context.env, DEFAULT_ACCOUNT, 'key.status', {}, ALL_SCOPES)
	return status.ok ? { apiKey: status.value.apiKey, sendCommandExists: SEND_COMMAND_EXISTS } : status
}

async function accountResponse(context: Context, status: Parameters<typeof accountPage>[1], httpStatus: number, retry?: Parameters<typeof accountPage>[6]): Promise<Response> {
	const key = await keyView(context)
	if ('ok' in key) return commandFailed(context, key)
	return reply(httpStatus, accountPage(context.account, status, context.mode, context.auth, context.via, key, retry))
}

async function startFailed(context: Context, failure: CommandFailure): Promise<Response> {
	if (failure.code !== 'params') return commandFailed(context, failure)
	const status = await runCommand(context.env, context.account, 'auth.status', ACCOUNT_PAGE_STATUS, ALL_SCOPES)
	if (!status.ok) return commandFailed(context, status)
	return accountResponse(context, status.value, 400, { error: failure.error, phone: context.form.get('phone') ?? '' })
}

const CONFIRM_NEEDED = 'Tick the box to confirm that the current key stops working.'

async function changeKey(context: Context, action: 'rotate' | 'revoke'): Promise<Response> {
	const here = { ...context, account: DEFAULT_ACCOUNT } // the failure page links back to a real account
	const key = await keyView(context)
	if ('ok' in key) return commandFailed(here, key)
	if ((key.apiKey !== null || action === 'revoke') && !context.form.has('confirm')) return reply(400, failurePage(DEFAULT_ACCOUNT, 'params', CONFIRM_NEEDED, context.via))
	const send = context.form.has('send')
	const result = await runCommand(context.env, DEFAULT_ACCOUNT, action === 'rotate' ? 'key.rotate' : 'key.revoke', action === 'rotate' ? { send } : {}, ALL_SCOPES)
	forgetStoredKey() // this isolate refuses the old key at once; others within the cache's 30 seconds
	if (!result.ok) return commandFailed(here, result)
	if ('key' in result.value) return reply(200, newKeyPage(result.value.key, result.value.send, context.origin, context.via)) // the key is in this response and nowhere else
	return reply(200, noticePage({ title: 'Key revoked', text: 'The key no longer works.', signedIn: context.via, back: accountPath(DEFAULT_ACCOUNT) }))
}

const accountPattern = (action?: AccountAction): RegExp => new RegExp(`^${accountPath('([^/]+)', action)}$`)

export const UI_ROUTES: readonly Route[] = [
	{
		method: 'GET',
		pattern: /^\/ui$/,
		access: 'public',
		only: 'password',
		handle: ({ signedIn }) => (signedIn ? redirect(accountPath(DEFAULT_ACCOUNT)) : reply(200, signInPage())),
	},
	{
		method: 'GET',
		pattern: /^\/ui$/,
		access: 'public',
		only: 'access',
		handle: ({ signedIn }) => (signedIn ? redirect(accountPath(DEFAULT_ACCOUNT)) : accessRefused()),
	},
	{
		method: 'POST',
		pattern: /^\/ui\/login$/,
		access: 'public',
		only: 'password',
		handle: async ({ env, form, now }) =>
			(await tokenMatches((form.get('token') ?? '').trim(), secretsOf(env).api))
				? redirect(accountPath(DEFAULT_ACCOUNT), await issueSession(secretsOf(env).api, now))
				: reply(401, signInPage('That token was not accepted.')),
	},
	{ method: 'POST', pattern: /^\/ui\/logout-session$/, access: 'public', only: 'password', handle: () => redirect('/ui', clearedSession) },
	{
		method: 'GET',
		pattern: /^\/ui\/accounts$/,
		access: 'session',
		handle: ({ query, via }) => {
			const account = query.get('account') ?? ''
			return ACCOUNT_NAME.test(account) ? redirect(accountPath(account)) : reply(400, invalidAccountPage(account, via))
		},
	},
	{
		method: 'GET',
		pattern: accountPattern(),
		access: 'session',
		handle: onCommand('auth.status', () => ACCOUNT_PAGE_STATUS, (context, status) => accountResponse(context, status, 200)),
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
		handle: onCommand('auth.cancel', () => ({}), ({ account }) => redirect(accountPath(account)), cancelFailed),
	},
	{
		method: 'POST',
		pattern: accountPattern('logout'),
		access: 'session',
		handle: onCommand('auth.logout', (form) => ({ force: form.has('force') }), ({ account, via }, { unlink }) => reply(200, logoutPage(account, unlink, via))),
	},
	{ method: 'POST', pattern: new RegExp(`^${keyPath('rotate')}$`), access: 'session', handle: (context) => changeKey(context, 'rotate') },
	{ method: 'POST', pattern: new RegExp(`^${keyPath('revoke')}$`), access: 'session', handle: (context) => changeKey(context, 'revoke') },
	{
		method: 'POST',
		pattern: accountPattern('connect'),
		access: 'session',
		handle: onCommand('auth.status', () => ({ connect: true }), ({ account, via }, status) => reply(200, connectPage(account, status, via))),
	},
]

// A page cannot set Sec-Fetch-Site, so it decides when present; a browser may send Origin: null beside it.
function sameOrigin(request: Request, origin: string): boolean {
	const site = request.headers.get('Sec-Fetch-Site')
	const claimed = request.headers.get('Origin')
	if (site === null) return claimed === origin
	return site === 'same-origin' && (claimed === null || claimed === 'null' || claimed === origin)
}

const closed = (text: string): Response => reply(500, noticePage({ title: 'Server misconfigured', text, signedIn: false }))
const MISCONFIGURED = 'This deploy is misconfigured, so the pages are closed. Its owner can read why from GET /v1/version with the API token.' // a visitor is not told which setting is wrong

async function respond(request: Request, env: Env): Promise<Response> {
	const { api } = secretsOf(env)
	if (!api) return closed('The API token is not set on this Worker.')
	const pages = readPages(env)
	if (pages.mode === 'misconfigured') return closed(MISCONFIGURED)
	const auth = readAuth(env)
	if (pages.mode === 'password' && auth.mode === 'misconfigured' && auth.problem === 'same-as-api-token') return closed(MISCONFIGURED) // the agent would hold the pages' password
	const url = new URL(request.url)
	const route = UI_ROUTES.find(({ method, pattern, only }) => method === request.method && pattern.test(url.pathname) && (only === undefined || only === pages.mode))
	if (!route) return reply(404, noticePage({ title: 'Not found', text: 'There is no such page.', signedIn: false }))
	const posting = request.method === 'POST'
	if (posting && !sameOrigin(request, url.origin)) return reply(403, noticePage({ title: 'Forbidden', text: 'This request did not come from this site.', signedIn: false }))

	const now = Date.now()
	const via = pages.mode
	const signedIn = pages.mode === 'access' ? await passedAccess(request, pages, now) : await hasSession(request, api, now)
	if (route.access === 'session' && !signedIn) return pages.mode === 'access' ? accessRefused() : reply(401, signInPage('Sign in to continue.'))
	const account = route.pattern.exec(url.pathname)?.[1] ?? ''
	if (account !== '' && !ACCOUNT_NAME.test(account)) return reply(400, invalidAccountPage(account, via))
	const form = new URLSearchParams(posting ? await request.text() : '')
	return route.handle({ env, mode: readServiceMode(env), auth, via, account, origin: url.origin, form, query: url.searchParams, signedIn, now })
}

/** Every /ui response passes here, so each one carries the security headers and no error escapes as a bare 500. */
export async function handleUi(request: Request, env: Env): Promise<Response> {
	let response: Response
	try {
		response = await respond(request, env)
	} catch (err) {
		log(unexpectedLine('page', describeError(err)))
		response = reply(500, noticePage({ title: 'Something went wrong', text: 'The server could not finish this request. Try again in a minute.', signedIn: false }))
	}
	for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.headers.set(name, value)
	return response
}
