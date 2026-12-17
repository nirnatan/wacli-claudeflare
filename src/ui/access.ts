import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from 'jose'
import type { JSONWebKeySet } from 'jose'
import { log, unexpectedLine } from '../log'
import type { PagesSetting } from '../auth'

type AccessSetting = Extract<PagesSetting, { mode: 'access' }>

export type FetchKeys = (issuer: string) => Promise<JSONWebKeySet | null>

const KEYS_TTL_MS = 3_600_000 // Cloudflare rotates every 6 weeks and keeps the previous key valid for 7 days
const MAX_KEYS_AGE_MS = 7 * 86_400_000 // Cloudflare keeps a rotated-out key valid for 7 days, so older held keys are not trusted
const RETRY_MS = 10_000 // between attempts while no key is held or the held ones are old
const REFETCH_FOR_UNKNOWN_KEY_MS = 60_000 // a token naming an unknown key is the only input an anonymous caller controls, so it buys one fetch a minute

type KeySet = ReturnType<typeof createLocalJWKSet>

interface Held {
	readonly keys: JSONWebKeySet['keys']
	readonly set: KeySet // built once per fetch, because createLocalJWKSet clones and imports every key it is given
	readonly fetchedAt: number
	readonly attemptedAt: number
}

const NO_KEYS = createLocalJWKSet({ keys: [] })
const NOTHING: Held = { keys: [], set: NO_KEYS, fetchedAt: 0, attemptedAt: -Infinity }
const held = new Map<string, Held>() // per issuer, for the life of the isolate

function fetchFailed(why: string): null {
	log(unexpectedLine('page', `the Cloudflare Access signing keys could not be fetched (${why})`)) // never the URL, team or answer; the throttle in keysFor bounds the lines
	return null
}

export async function fetchCerts(issuer: string): Promise<JSONWebKeySet | null> {
	try {
		const response = await fetch(`${issuer}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(5000) })
		if (!response.ok) return fetchFailed(`status ${response.status}`)
		const body: unknown = await response.json()
		const keys = (body as { keys?: unknown } | null)?.keys
		return Array.isArray(keys) ? { keys: keys as JSONWebKeySet['keys'] } : fetchFailed('no key list in the answer') // a malformed key fails the verification, which is a refusal
	} catch (err) {
		return fetchFailed(err instanceof Error ? err.name : 'unknown error')
	}
}

function keySetOf(keys: JSONWebKeySet['keys']): KeySet | null {
	try {
		return createLocalJWKSet({ keys })
	} catch {
		return null // an entry that is not an object
	}
}

async function keysFor(issuer: string, kid: string | undefined, now: number, fetchKeys: FetchKeys): Promise<KeySet> {
	let current = held.get(issuer) ?? NOTHING
	const stale = now - current.fetchedAt >= KEYS_TTL_MS
	const unknownKey = !stale && !current.keys.some((key) => key.kid === kid)
	if ((stale || unknownKey) && now - current.attemptedAt >= (unknownKey ? REFETCH_FOR_UNKNOWN_KEY_MS : RETRY_MS)) {
		const fetched = await fetchKeys(issuer)
		const set = fetched === null ? null : keySetOf(fetched.keys)
		current = fetched === null || set === null ? { ...current, attemptedAt: now } : { keys: fetched.keys, set, fetchedAt: now, attemptedAt: now }
		held.set(issuer, current)
	}
	return now - current.fetchedAt >= MAX_KEYS_AGE_MS ? NO_KEYS : current.set
}

/**
 * The signed-in person when the request carries a valid Cloudflare Access application token, else null. It never throws.
 * When the setting lists emails, only a listed one is a person here. Only the header counts: a cookie alone is not read. A service token has no email, and is not a person.
 * It checks the signature against the team's keys, `iss`, `aud` and the times, because the header's presence proves nothing.
 */
export async function accessIdentity(request: Request, setting: AccessSetting, now: number, fetchKeys: FetchKeys = fetchCerts): Promise<{ readonly email: string } | null> {
	const token = request.headers.get('Cf-Access-Jwt-Assertion')
	if (token === null || token === '') return null
	try {
		const keys = await keysFor(setting.issuer, decodeProtectedHeader(token).kid, now, fetchKeys)
		const { payload } = await jwtVerify(token, keys, {
			algorithms: ['RS256'],
			issuer: setting.issuer,
			audience: setting.audience,
			currentDate: new Date(now),
			requiredClaims: ['exp'],
		})
		const { type, email } = payload
		if (type !== 'app' || typeof email !== 'string' || email === '') return null
		return setting.emails.length === 0 || setting.emails.includes(email.toLowerCase()) ? { email } : null
	} catch {
		return null
	}
}
