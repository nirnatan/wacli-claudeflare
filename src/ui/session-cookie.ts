import { tokenMatches } from '../http'

const NAME = 'wacli_session'
const SESSION_SECONDS = 3600
const ATTRIBUTES = 'HttpOnly; Secure; SameSite=Strict; Path=/ui'
const VALUE = /(?:^|;\s*)wacli_session=(\d{1,12})\.([0-9a-f]{64})(?:;|$)/
const encoder = new TextEncoder()

async function sign(expires: string, secret: string): Promise<string> {
	const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
	const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`ui-session.${expires}`)))
	return Array.from(mac, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** A Set-Cookie value holding an expiry (unix seconds) and its HMAC under the API token. */
export async function issueSession(secret: string, nowMs: number): Promise<string> {
	const expires = String(Math.floor(nowMs / 1000) + SESSION_SECONDS)
	return `${NAME}=${expires}.${await sign(expires, secret)}; ${ATTRIBUTES}; Max-Age=${SESSION_SECONDS}`
}

export const clearedSession = `${NAME}=; ${ATTRIBUTES}; Max-Age=0`

export async function hasSession(request: Request, secret: string, nowMs: number): Promise<boolean> {
	const [, expires, mac] = VALUE.exec(request.headers.get('Cookie') ?? '') ?? []
	if (expires === undefined || mac === undefined) return false
	return Number(expires) * 1000 > nowMs && (await tokenMatches(mac, await sign(expires, secret)))
}
