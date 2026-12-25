import { ACCOUNT_NAME, DEFAULT_ACCOUNT } from '../account-name'
import { AUTH_CACHE_MS, AuthLookupFailed, deploymentAuth, forgetDeploymentAuth } from '../deployment-auth'
import type { PagesGrant } from '../page-auth'
import type { CommandFailure } from '../commands/define'
import type { CommandName, CommandOutput } from '../commands/registry'
import { runCommand } from '../commands/run'
import { choosePages, PAGES_PROBLEM_TEXT, parsePages, readAuth, readPages, secretsOf } from '../auth'
import type { AuthSetting, PagesChoice } from '../auth'
import { PAGES_CALLER } from '../scopes'
import { HTTP_STATUS, tokenMatches } from '../http'
import { log, unexpectedLine } from '../log'
import { describeError } from '../wa/errors'
import type { Markup } from './html'
import { accessPath, accountPath, keyPath, MODE_PATH, PASSWORD_PATH } from './paths'
import type { AccountAction } from './paths'
import { PAGE_SCRIPT_HASH } from './page-script'
import { passedAccess } from './access'
import { clearedSession, hasSession, issueSession } from './session-cookie'
import { accessRequiredPage, accountPage, connectPage, failurePage, invalidAccountPage, logoutPage, newKeyPage, noticePage, signInPage } from './views'
import type { PagesView, Via } from './views'

const SECURITY_HEADERS = {
	'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${PAGE_SCRIPT_HASH}'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
	'Cache-Control': 'no-store',
	'Referrer-Policy': 'same-origin',
	'X-Content-Type-Options': 'nosniff',
}

interface Context {
	readonly env: Env
	readonly auth: AuthSetting
	readonly via: Via // how the pages sign in on this deploy
	readonly choice: PagesChoice // and who chose it
	readonly request: Request
	readonly signInIsStored: boolean // a password the owner stored signs in, not the API token
	readonly account: string // the validated name from the path, or the default account on routes without one (the key's)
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

/** Runs a handler only for a form whose box was ticked; the refusal says what the box is for. */
const confirmed = (refusal: string, handle: (context: Context) => Response | Promise<Response>) => (context: Context): Response | Promise<Response> =>
	context.form.has('confirm') ? handle(context) : commandFailed(context, { ok: false, code: 'params', error: refusal })

function onCommand<N extends CommandName>(
	name: N,
	params: (form: URLSearchParams) => unknown, // raw form input: the command's schema is the validation
	render: (context: Context, value: CommandOutput<N>) => Response | Promise<Response>,
	failed: (context: Context, failure: CommandFailure) => Response | Promise<Response> = commandFailed,
): Route['handle'] {
	return async (context) => {
		const result = await runCommand(context.env, context.account, name, params(context.form), PAGES_CALLER) // the pages are the owner's, and carry every scope
		return result.ok ? render(context, result.value) : failed(context, result)
	}
}

// The phone accepted while the page was open: the account page shows where the pairing is now.
const cancelFailed = (context: Context, failure: CommandFailure): Response =>
	failure.code === 'conflict' ? redirect(accountPath(context.account)) : commandFailed(context, failure)

const pagesView = ({ choice, origin }: Context): PagesView => ({ setBy: choice.setBy, host: new URL(origin).host })

const ACCOUNT_PAGE_STATUS = { drawQr: true } // the account draws the QR, so the gateway stays inside its 10 ms of CPU

async function startFailed(context: Context, failure: CommandFailure): Promise<Response> {
	if (failure.code !== 'params') return commandFailed(context, failure)
	const status = await runCommand(context.env, context.account, 'auth.status', ACCOUNT_PAGE_STATUS, PAGES_CALLER)
	if (!status.ok) return commandFailed(context, status)
	return reply(400, accountPage(context.account, status.value, status.value.serviceMode, context.auth, context.via, pagesView(context), { error: failure.error, phone: context.form.get('phone') ?? '' }))
}

const ACCESS_CONFIRM_NEEDED = 'Tick the box to confirm that the pages go back to the password.'
const CONFIRM_NEEDED = 'Tick the box to confirm that the key stops working.'

const keyId = (form: URLSearchParams): number => Number(form.get('id')) // a missing id is 0 and a malformed one NaN, which the command's schema refuses

function keyIssued(what: 'created' | 'rotated'): (context: Context, value: CommandOutput<'key.create'>) => Response {
	return ({ origin, auth, via }, { name, key, send }) => {
		forgetDeploymentAuth() // this isolate refuses a replaced key at once; others within the cache's 30 seconds
		return reply(200, newKeyPage(what, name, key, send, origin, auth, via)) // the key is in this response and nowhere else
	}
}

const revokeKey = onCommand('key.revoke', (form) => ({ id: keyId(form) }), ({ via }) => {
	forgetDeploymentAuth()
	return reply(200, noticePage({ title: 'Key revoked', text: `The key stops working within ${AUTH_CACHE_MS / 1000} seconds.`, signedIn: via, back: accountPath(DEFAULT_ACCOUNT) }))
})

const MODE_CONFIRM_NEEDED = 'Tick the box to confirm that sending is turned on.'

const setMode = onCommand('mode.set', (form) => ({ mode: form.get('mode') }), () => redirect(accountPath(DEFAULT_ACCOUNT)))

const SEND_CONFIRM_NEEDED = 'Tick the box to confirm the change.'

const keyChanged = (title: string, text: string, toolList = false) => ({ via }: Context): Response => {
	if (toolList) forgetDeploymentAuth() // the account reads the key's own setting and list at every send, but the gateway's cache decides which tools a caller is offered, and only a change of setting changes that
	return reply(200, noticePage({ title, text, signedIn: via, back: accountPath(DEFAULT_ACCOUNT) }))
}

const setKeySend = onCommand('key.send', (form) => ({ id: keyId(form), send: form.get('send') }), keyChanged('Key changed', `What the key may send is changed. A tool list an agent already holds can be out of date for up to ${AUTH_CACHE_MS / 1000} seconds; the service checks every send itself.`, true))
const chatAndJid = (form: URLSearchParams) => {
	const [chat, jid] = (form.get('chat') ?? '').split(' ') // the picker's option carries the chat's id and its JID, which neither holds a space
	return { id: keyId(form), chat, jid }
}

const addKeyChat = onCommand('key.chat.add', chatAndJid, keyChanged('Chat added', 'The key may now send to that chat.'))
const removeKeyChat = onCommand('key.chat.remove', (form) => ({ id: keyId(form), row: Number(form.get('row')) }), keyChanged('Chat removed', 'The key may no longer send to that chat.'))

const rotateKey = onCommand('key.rotate', (form) => ({ id: keyId(form) }), keyIssued('rotated'))

const back = accountPath(DEFAULT_ACCOUNT)

const waitText = (seconds: number): string => `Too many attempts. Try again in ${seconds} seconds.`

function tooMany(seconds: number, body: Markup): Response {
	const response = reply(429, body)
	response.headers.set('Retry-After', String(seconds))
	return response
}

const changePassword = onCommand(
	'pages.password',
	(form) => ({ current: form.get('current') ?? '', next: form.get('next') ?? '' }),
	async ({ via, now }, value) => {
		if (value.outcome === 'wait') return tooMany(value.seconds, noticePage({ title: 'Password not changed', text: waitText(value.seconds), signedIn: via, back }))
		if (value.outcome === 'wrong') return reply(403, noticePage({ title: 'Password not changed', text: 'The current password is not right.', signedIn: via, back }))
		forgetDeploymentAuth()
		const response = reply(200, noticePage({ title: 'Password changed', text: `This browser is signed in again. Every other session ends within ${AUTH_CACHE_MS / 1000} seconds, and a page already open in another tab may ask you to sign in again for that long.`, signedIn: via, back }))
		response.headers.set('Set-Cookie', await issueSession(value.secret, now))
		return response
	},
)

const accessInput = (form: URLSearchParams) => ({ team: form.get('team') ?? '', audience: form.get('audience') ?? '', emails: form.get('emails') ?? '' })

const NOT_VOUCHED = 'Cloudflare Access did not vouch for this request under these settings, so nothing was saved. Create the application for this address first, open these pages through it, and check the team domain and audience tag.'

const storeAccess = onCommand(
	'pages.access.enable',
	(form) => accessInput(form),
	() => {
		forgetDeploymentAuth()
		return redirect(back)
	},
)

async function enableAccess(context: Context): Promise<Response> {
	const { form, request, now, via } = context
	const setting = parsePages(accessInput(form))
	if (setting.mode !== 'access') return reply(400, noticePage({ title: 'Not saved', text: PAGES_PROBLEM_TEXT[setting.mode === 'password' ? 'half-set' : setting.problem], signedIn: via, back }))
	if (!(await passedAccess(request, setting, now))) return reply(403, noticePage({ title: 'Not saved', text: NOT_VOUCHED, signedIn: via, back })) // so the owner cannot lock themselves out
	return storeAccess(context)
}

const disableAccess = onCommand(
	'pages.access.disable',
	() => ({}),
	() => {
		forgetDeploymentAuth()
		return reply(200, noticePage({ title: 'Cloudflare sign-in is off', text: `The pages sign in with the password again. Other isolates stop asking Access within ${AUTH_CACHE_MS / 1000} seconds.`, signedIn: false, back: '/ui' }))
	},
)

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
		handle: async ({ env, form, now, signInIsStored }) => {
			if (signInIsStored) {
				const check = await env.ACCOUNT.getByName(DEFAULT_ACCOUNT).signIn(form.get('token') ?? '') // checked in the object, which throttles
				if (check.outcome === 'ok') return redirect(accountPath(DEFAULT_ACCOUNT), await issueSession(check.secret, now))
				return check.outcome === 'wait' ? tooMany(check.seconds, signInPage(waitText(check.seconds), true)) : reply(401, signInPage('That password was not accepted.', true))
			}
			return (await tokenMatches((form.get('token') ?? '').trim(), secretsOf(env).api))
				? redirect(accountPath(DEFAULT_ACCOUNT), await issueSession(secretsOf(env).api, now))
				: reply(401, signInPage('That token was not accepted.'))
		},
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
		handle: onCommand('auth.status', () => ACCOUNT_PAGE_STATUS, (context, status) => reply(200, accountPage(context.account, status, status.serviceMode, context.auth, context.via, pagesView(context)))),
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
	{
		method: 'POST',
		pattern: new RegExp(`^${keyPath('create')}$`),
		access: 'session',
		handle: onCommand('key.create', (form) => ({ name: form.get('name'), send: form.get('send') ?? 'none' }), keyIssued('created')),
	},
	{
		method: 'POST',
		pattern: new RegExp(`^${keyPath('rotate')}$`),
		access: 'session',
		handle: confirmed(CONFIRM_NEEDED, rotateKey),
	},
	{ method: 'POST', pattern: new RegExp(`^${keyPath('send')}$`), access: 'session', handle: confirmed(SEND_CONFIRM_NEEDED, setKeySend) },
	{ method: 'POST', pattern: new RegExp(`^${keyPath('chat-add')}$`), access: 'session', handle: addKeyChat },
	{ method: 'POST', pattern: new RegExp(`^${keyPath('chat-remove')}$`), access: 'session', handle: removeKeyChat },
	{
		method: 'POST',
		pattern: new RegExp(`^${keyPath('revoke')}$`),
		access: 'session',
		handle: confirmed(CONFIRM_NEEDED, revokeKey),
	},
	{
		method: 'POST',
		pattern: new RegExp(`^${PASSWORD_PATH}$`),
		access: 'session',
		only: 'password',
		handle: (context) => (context.form.get('again') === context.form.get('next') ? changePassword(context) : reply(400, noticePage({ title: 'Password not changed', text: 'The two new passwords differ.', signedIn: context.via, back }))),
	},
	{ method: 'POST', pattern: new RegExp(`^${accessPath('enable')}$`), access: 'session', only: 'password', handle: enableAccess },
	{
		method: 'POST',
		pattern: new RegExp(`^${accessPath('disable')}$`),
		access: 'session',
		only: 'access',
		handle: (context) =>
			context.choice.setBy === 'deploy'
				? reply(409, noticePage({ title: 'Not changed', text: 'Cloudflare sign-in is set by the Worker settings (ACCESS_TEAM_DOMAIN and ACCESS_AUD). Change it there.', signedIn: context.via, back }))
				: confirmed(ACCESS_CONFIRM_NEEDED, disableAccess)(context),
	},
	{
		method: 'POST',
		pattern: new RegExp(`^${MODE_PATH}$`),
		access: 'session',
		handle: (context) => (context.form.get('mode') === 'read-send' ? confirmed(MODE_CONFIRM_NEEDED, setMode)(context) : setMode(context)), // turning it off needs no box
	},
	{
		method: 'POST',
		pattern: accountPattern('interval'),
		access: 'session',
		handle: onCommand(
			'sync.interval',
			(form) => ({ minutes: form.get('minutes') === '' ? null : Number(form.get('minutes')) }), // a missing field is 0, which is refused
			({ account }) => redirect(accountPath(account)),
		),
	},
	{
		method: 'POST',
		pattern: accountPattern('quiet'),
		access: 'session',
		handle: onCommand(
			'sync.quiet',
			(form) => {
				const time = (name: string): string | null => (form.get(name) === '' ? null : (form.get(name) ?? '')) // a missing field is refused, not read as cleared
				return { sleep: time('sleep'), wake: time('wake'), zone: form.get('zone') }
			},
			({ account }) => redirect(accountPath(account)),
		),
	},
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
	const deploy = readPages(env)
	if (deploy.mode === 'misconfigured') return closed(MISCONFIGURED)
	const auth = readAuth(env)
	const grant: PagesGrant | null = deploy.mode === 'password' ? (await deploymentAuth(env)).pages : null // a deploy whose settings choose Access never asks
	if (deploy.mode === 'password' && auth.mode === 'misconfigured' && auth.problem === 'same-as-api-token' && grant?.secret === null) return closed(MISCONFIGURED) // the agent would hold the pages' password, unless a stored one is in force
	const choice = choosePages(deploy, grant?.access ?? null)
	const pages = choice.setting
	const url = new URL(request.url)
	const route = UI_ROUTES.find(({ method, pattern, only }) => method === request.method && pattern.test(url.pathname) && (only === undefined || only === pages.mode))
	if (!route) return reply(404, noticePage({ title: 'Not found', text: 'There is no such page.', signedIn: false }))
	const posting = request.method === 'POST'
	if (posting && !sameOrigin(request, url.origin)) return reply(403, noticePage({ title: 'Forbidden', text: 'This request did not come from this site.', signedIn: false }))

	const now = Date.now()
	const via = pages.mode
	const secret = grant?.secret ?? api
	const signedIn = pages.mode === 'access' ? await passedAccess(request, pages, now) : await hasSession(request, secret, now)
	const signInIsStored = (grant?.secret ?? null) !== null
	if (route.access === 'session' && !signedIn) return pages.mode === 'access' ? accessRefused() : reply(401, signInPage('Sign in to continue.', signInIsStored))
	const named = route.pattern.exec(url.pathname)?.[1]
	if (named !== undefined && !ACCOUNT_NAME.test(named)) return reply(400, invalidAccountPage(named, via))
	const account = named ?? DEFAULT_ACCOUNT
	const form = new URLSearchParams(posting ? new TextDecoder().decode(await request.arrayBuffer()) : '') // text() makes workerd warn on every form post
	return route.handle({ env, auth, via, choice, request, signInIsStored, account, origin: url.origin, form, query: url.searchParams, signedIn, now })
}

/** Every /ui response passes here, so each one carries the security headers and no error escapes as a bare 500. */
export async function handleUi(request: Request, env: Env): Promise<Response> {
	let response: Response
	try {
		response = await respond(request, env)
	} catch (err) {
		if (!(err instanceof AuthLookupFailed)) log(unexpectedLine('page', describeError(err))) // the failed lookup was logged once, when it happened
		response = reply(500, noticePage({ title: 'Something went wrong', text: 'The server could not finish this request. Try again in a minute.', signedIn: false }))
	}
	for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.headers.set(name, value)
	return response
}
