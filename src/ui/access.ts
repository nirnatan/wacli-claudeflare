import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from 'jose'
import type { JSONWebKeySet } from 'jose'
import type { PagesSetting } from '../auth'

type AccessSetting = Extract<PagesSetting, { mode: 'access' }>

export type FetchKeys = (issuer: string) => Promise<JSONWebKeySet | null>

const KEYS_TTL_MS = 3_600_000 // Cloudflare rotates every 6 weeks and keeps the previous key valid for 7 days
const RETRY_MS = 10_000 // between attempts while no key is held or the held ones are old
const REFETCH_FOR_UNKNOWN_KEY_MS = 60_000 // a token naming an unknown key is the only input an anonymous caller controls, so it buys one fetch a minute

interface Held {
	readonly keys: JSONWebKeySet['keys']
	readonly fetchedAt: number
	readonly attemptedAt: number
}

const NOTHING: Held = { keys: [], fetchedAt: 0, attemptedAt: -Infinity }
const held = new Map<string, Held>() // per issuer, for the life of the isolate

export async function fetchCerts(issuer: string): Promise<JSONWebKeySet | null> {
	try {
		const response = await fetch(`${issuer}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(5000) })
		if (!response.ok) return null
		const body: unknown = await response.json()
		const keys = (body as { keys?: unknown } | null)?.keys
		return Array.isArray(keys) ? { keys: keys as JSONWebKeySet['keys'] } : null // a malformed key fails the verification, which is a refusal
	} catch {
		return null
	}
}

async function keysFor(issuer: string, kid: string | undefined, now: number, fetchKeys: FetchKeys): Promise<JSONWebKeySet['keys']> {
	let current = held.get(issuer) ?? NOTHING
	const stale = now - current.fetchedAt >= KEYS_TTL_MS
	const unknownKey = !stale && !current.keys.some((key) => key.kid === kid)
	if ((stale || unknownKey) && now - current.attemptedAt >= (unknownKey ? REFETCH_FOR_UNKNOWN_KEY_MS : RETRY_MS)) {
		const fetched = await fetchKeys(issuer)
		current = fetched === null ? { ...current, attemptedAt: now } : { keys: fetched.keys, fetchedAt: now, attemptedAt: now }
		held.set(issuer, current)
	}
	return current.keys
}

/**
 * The signed-in person when the request carries a valid Cloudflare Access application token, else null. It never throws.
 * Only the header counts: a cookie alone is not read. A service token has no email, and is not a person.
 * It checks the signature against the team's keys, `iss`, `aud` and the times, because the header's presence proves nothing.
 */
export async function accessIdentity(request: Request, setting: AccessSetting, now: number, fetchKeys: FetchKeys = fetchCerts): Promise<{ readonly email: string } | null> {
	const token = request.headers.get('Cf-Access-Jwt-Assertion')
	if (token === null || token === '') return null
	try {
		const keys = await keysFor(setting.issuer, decodeProtectedHeader(token).kid, now, fetchKeys)
		const { payload } = await jwtVerify(token, createLocalJWKSet({ keys }), {
			algorithms: ['RS256'],
			issuer: setting.issuer,
			audience: setting.audience,
			currentDate: new Date(now),
			requiredClaims: ['exp'],
		})
		const { type, email } = payload
		return type === 'app' && typeof email === 'string' && email !== '' ? { email } : null
	} catch {
		return null
	}
}
