import type { CommandName } from '../commands/registry'
import { PHONE_DIGITS } from '../commands/auth'
import { ACCOUNT_NAME, HTTP_STATUS, tokenMatches } from '../http'
import type { LogoutResult, StatusResult } from '../wa/session'
import type { Markup } from './html'
import { clearedSession, hasSession, issueSession } from './session-cookie'
import { accountPage, connectPage, failurePage, invalidAccountPage, invalidPhonePage, logoutPage, noticePage, signInPage } from './views'

const DEFAULT_ACCOUNT = 'default'
const ACCOUNT_PAGE = /^\/ui\/accounts\/([^/]+)$/
const ACCOUNT_ACTION = /^\/ui\/accounts\/([^/]+)\/(start|logout|connect)$/

const SECURITY_HEADERS = {
	'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
	'Cache-Control': 'no-store',
	'Referrer-Policy': 'same-origin',
	'X-Content-Type-Options': 'nosniff',
}

type AccountRoute = { kind: 'account' | 'start' | 'logout' | 'connect'; account: string }
type Route = { kind: 'home' } | { kind: 'login' } | { kind: 'sign-out' } | { kind: 'switch' } | AccountRoute

function matchRoute(method: string, pathname: string): Route | undefined {
	if (method === 'GET') {
		if (pathname === '/ui') return { kind: 'home' }
		if (pathname === '/ui/accounts') return { kind: 'switch' }
		const account = ACCOUNT_PAGE.exec(pathname)?.[1]
		return account === undefined ? undefined : { kind: 'account', account }
	}
	if (method !== 'POST') return undefined
	if (pathname === '/ui/login') return { kind: 'login' }
	if (pathname === '/ui/logout-session') return { kind: 'sign-out' }
	const [, account, action] = ACCOUNT_ACTION.exec(pathname) ?? []
	return account !== undefined && (action === 'start' || action === 'logout' || action === 'connect') ? { kind: action, account } : undefined
}

// A page cannot set Sec-Fetch-Site, so it decides when present; a browser may send Origin: null beside it.
function sameOrigin(request: Request, origin: string): boolean {
	const site = request.headers.get('Sec-Fetch-Site')
	const claimed = request.headers.get('Origin')
	if (site === null) return claimed === origin
	return site === 'same-origin' && (claimed === null || claimed === 'null' || claimed === origin)
}

function reply(status: number, body: Markup): Response {
	return new Response(body.text, { status, headers: { ...SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8' } })
}

function redirect(location: string, cookie?: string): Response {
	const headers = new Headers({ ...SECURITY_HEADERS, Location: location })
	if (cookie !== undefined) headers.set('Set-Cookie', cookie)
	return new Response(null, { status: 303, headers })
}

const COMMAND: Record<AccountRoute['kind'], CommandName> = { account: 'auth.status', start: 'auth.start', logout: 'auth.logout', connect: 'auth.status' }

const digitsOf = (phone: string | null): string => (phone ?? '').replace(/\D/g, '') // what a person types: +972 50-123 4567

function paramsFor(kind: AccountRoute['kind'], form: URLSearchParams): unknown {
	switch (kind) {
		case 'account':
			return {}
		case 'start':
			return { method: form.get('method'), phone: digitsOf(form.get('phone')) } // the command's schema stays strict
		case 'logout':
			return { force: form.has('force') }
		case 'connect':
			return { connect: true }
	}
}

async function act({ kind, account }: AccountRoute, env: Env, form: URLSearchParams): Promise<Response> {
	if (kind === 'start' && form.get('method') === 'code' && !PHONE_DIGITS.test(digitsOf(form.get('phone')))) {
		return reply(400, invalidPhonePage(account, form.get('phone') ?? ''))
	}
	const result = await env.ACCOUNT.getByName(account).execute(COMMAND[kind], paramsFor(kind, form))
	if (!result.ok) return reply(HTTP_STATUS[result.code], failurePage(account, result.code, result.error))
	switch (kind) {
		case 'account':
			return reply(200, accountPage(account, result.value as StatusResult))
		case 'connect':
			return reply(200, connectPage(account, result.value as StatusResult))
		case 'logout':
			return reply(200, logoutPage(account, (result.value as LogoutResult).unlink))
		case 'start':
			return redirect(`/ui/accounts/${account}`)
	}
}

export async function handleUi(request: Request, env: Env): Promise<Response> {
	if (!env.API_TOKEN) return reply(500, noticePage('Server misconfigured', 'The API token is not set on this Worker.'))
	const url = new URL(request.url)
	const route = matchRoute(request.method, url.pathname)
	if (!route) return reply(404, noticePage('Not found', 'There is no such page.'))
	const posting = request.method === 'POST'
	if (posting && !sameOrigin(request, url.origin)) return reply(403, noticePage('Forbidden', 'This request did not come from this site.'))

	const form = new URLSearchParams(posting ? await request.text() : '')
	const now = Date.now()
	if (route.kind === 'login') {
		if (!(await tokenMatches(form.get('token') ?? '', env.API_TOKEN))) return reply(401, signInPage('That token was not accepted.'))
		return redirect(`/ui/accounts/${DEFAULT_ACCOUNT}`, await issueSession(env.API_TOKEN, now))
	}
	if (route.kind === 'sign-out') return redirect('/ui', clearedSession)

	const signedIn = await hasSession(request, env.API_TOKEN, now)
	if (route.kind === 'home') return signedIn ? redirect(`/ui/accounts/${DEFAULT_ACCOUNT}`) : reply(200, signInPage())
	if (!signedIn) return reply(401, signInPage('Sign in to continue.'))

	const account = route.kind === 'switch' ? (url.searchParams.get('account') ?? '') : route.account
	if (!ACCOUNT_NAME.test(account)) return reply(400, invalidAccountPage(account))
	return route.kind === 'switch' ? redirect(`/ui/accounts/${account}`) : act(route, env, form)
}
