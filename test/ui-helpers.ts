import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import jsQR from 'jsqr'
import { expect } from 'vitest'
import gateway from '../src/gateway'
import { LOCAL_TIME_HASH, LOCAL_TIME_SCRIPT } from '../src/ui/local-time'

export const ORIGIN = 'https://example.test'

interface UiInit {
	method?: string
	form?: Record<string, string>
	cookie?: string
	origin?: string | null // null sends no Origin header
	site?: string | null // the browser's Sec-Fetch-Site; null sends none
	headers?: Record<string, string> // extra request headers, as Cloudflare Access adds its token
}

const HARDENING = {
	'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${LOCAL_TIME_HASH}'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
	'cache-control': 'no-store',
	'referrer-policy': 'same-origin',
	'x-content-type-options': 'nosniff',
}

export function expectHardened(res: Response): void {
	for (const [name, value] of Object.entries(HARDENING)) expect(res.headers.get(name), name).toBe(value)
}

/** Sends a request the way a browser on the page would, to this Worker or to the gateway with another env, and checks the security headers every response must carry. */
export async function ui(path: string, { method = 'GET', form, cookie, origin = ORIGIN, site = 'same-origin', headers: extra }: UiInit = {}, uiEnv?: Env): Promise<Response> {
	const headers: Record<string, string> = { ...extra }
	if (site !== null) headers['Sec-Fetch-Site'] = site
	if (form) headers['Content-Type'] = 'application/x-www-form-urlencoded'
	if (cookie) headers.Cookie = cookie
	if (origin !== null) headers.Origin = origin
	const request = (): Request<unknown, IncomingRequestCfProperties> =>
		new Request(`${ORIGIN}${path}`, { method, headers, body: form ? new URLSearchParams(form).toString() : undefined, redirect: 'manual' })
	const res = await (uiEnv ? gateway.fetch(request(), uiEnv) : exports.default.fetch(request()))
	expectHardened(res)
	return res
}

export const post = (path: string, cookie: string | undefined, form: Record<string, string> = {}) => ui(path, { method: 'POST', form, cookie })

export const cookiePair = (res: Response): string => (res.headers.get('Set-Cookie') ?? '').split(';')[0] ?? ''

export async function signIn(token = 'test-token'): Promise<string> {
	return cookiePair(await ui('/ui/login', { method: 'POST', form: { token } }))
}

export const inObject = (account: string, body: () => void): Promise<void> => runInDurableObject(env.ACCOUNT.getByName(account), body)

export interface Page {
	title: string | undefined
	refreshes: boolean
	error: string | undefined
	forms: string[] // "button label -> action", in page order
	text: string
}

/** The parts of a page the tests check for structure, so wording changes do not break them. */
/** A page as a reader of its text sees it: UTC times without their `<time>` tags, and without the script that localises them. */
export const plain = (page: string): string => page.replace(`<script>${LOCAL_TIME_SCRIPT}</script>\n`, '').replace(/<time datetime="[^"]*">(.*?)<\/time>/g, '$1')

export async function readPage(res: Response): Promise<Page> {
	const text = plain(await res.text())
	return {
		title: /<title>([^<]*)<\/title>/.exec(text)?.[1],
		refreshes: text.includes('<meta http-equiv="refresh"'),
		error: /<p class="error">(.*?)<\/p>/s.exec(text)?.[1],
		forms: Array.from(text.matchAll(/<form[^>]*action="([^"]*)"[^>]*>.*?<button[^>]*>([^<]*)<\/button>.*?<\/form>/gs), ([, action, button]) => `${button} -> ${action}`),
		text,
	}
}

/** Reads the QR out of the page's SVG the way a phone would: rasterise the dark runs, then decode. */
export function decodeQr(page: string): string | null {
	const svg = /<svg[^>]*viewBox="0 0 (\d+) \d+"[^>]*>.*?<path [^>]*d="([^"]*)"/s.exec(page)
	if (!svg) return null
	const modules = Number(svg[1])
	const scale = 6
	const width = modules * scale
	const pixels = new Uint8ClampedArray(width * width * 4).fill(255)
	for (const [, col, row, run] of svg[2]?.matchAll(/M(\d+) (\d+)h(\d+)/g) ?? []) {
		for (let y = Number(row) * scale; y < (Number(row) + 1) * scale; y++) {
			pixels.fill(0, (y * width + Number(col) * scale) * 4, (y * width + (Number(col) + Number(run)) * scale) * 4)
		}
	}
	for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255
	return jsQR(pixels, width, width)?.data ?? null
}
