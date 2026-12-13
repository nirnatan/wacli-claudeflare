import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import jsQR from 'jsqr'
import { expect } from 'vitest'
import type { Account } from '../src/gateway'
import type { FakeSocket, FakeWhatsApp } from './fake-whatsapp'

export const ORIGIN = 'https://example.test'

interface UiInit {
	method?: string
	form?: Record<string, string>
	cookie?: string
	origin?: string | null // null sends no Origin header
	site?: string | null // the browser's Sec-Fetch-Site; null sends none
}

const HARDENING = {
	'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
	'cache-control': 'no-store',
	'referrer-policy': 'same-origin',
	'x-content-type-options': 'nosniff',
}

export function expectHardened(res: Response): void {
	for (const [name, value] of Object.entries(HARDENING)) expect(res.headers.get(name), name).toBe(value)
}

/** Sends a request to the UI and checks the security headers every response must carry. */
export async function ui(path: string, { method = 'GET', form, cookie, origin = ORIGIN, site = 'same-origin' }: UiInit = {}): Promise<Response> {
	const headers: Record<string, string> = {}
	if (site !== null) headers['Sec-Fetch-Site'] = site
	if (form) headers['Content-Type'] = 'application/x-www-form-urlencoded'
	if (cookie) headers.Cookie = cookie
	if (origin !== null) headers.Origin = origin
	const res = await exports.default.fetch(new Request(`${ORIGIN}${path}`, { method, headers, body: form ? new URLSearchParams(form).toString() : undefined, redirect: 'manual' }))
	expectHardened(res)
	return res
}

export const post = (path: string, cookie: string | undefined, form: Record<string, string> = {}) => ui(path, { method: 'POST', form, cookie })

export const cookiePair = (res: Response): string => (res.headers.get('Set-Cookie') ?? '').split(';')[0] ?? ''

export async function signIn(token = 'test-token'): Promise<string> {
	return cookiePair(await ui('/ui/login', { method: 'POST', form: { token } }))
}

/** Replaces what the account's sockets do with the fake, and lets the test play WhatsApp from inside the object. */
export function useFake(account: string, wa: FakeWhatsApp, onSocket: (socket: FakeSocket) => void = () => {}): Promise<void> {
	return runInDurableObject(env.ACCOUNT.getByName(account), (instance: Account) => {
		instance.createSocket = async (auth, signal) => {
			const created = await wa.createSocket(auth, signal)
			if (created.ok) onSocket(wa.last)
			return created
		}
	})
}

export const inObject = (account: string, body: () => void): Promise<void> => runInDurableObject(env.ACCOUNT.getByName(account), body)

export const later = (action: () => void) => setTimeout(action, 0) // the object's own timer: its I/O cannot be driven from the test's context

/** Reads the QR out of the page's SVG the way a phone would: rasterise the modules, then decode. */
export function decodeQr(page: string): string | null {
	const svg = /<svg[^>]*viewBox="0 0 (\d+) \d+"[^>]*>.*?<path fill="[^"]*" d="([^"]*)"/s.exec(page)
	if (!svg) return null
	const modules = Number(svg[1])
	const scale = 6
	const width = modules * scale
	const pixels = new Uint8ClampedArray(width * width * 4).fill(255)
	for (const [, col, row] of svg[2]?.matchAll(/M(\d+),(\d+)h1v1h-1z/g) ?? []) {
		for (let y = Number(row) * scale; y < (Number(row) + 1) * scale; y++) {
			for (let x = Number(col) * scale; x < (Number(col) + 1) * scale; x++) pixels.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3)
		}
	}
	return jsQR(pixels, width, width)?.data ?? null
}
