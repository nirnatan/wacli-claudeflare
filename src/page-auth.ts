import { parsePages } from './auth'
import type { Sql } from './db/sql'
import { digest, tokenMatches } from './http'
import { isoTime } from './read/time'
import type { Throttle } from './throttle'

export const PASSWORD_ITERATIONS = 100_000 // the edge refuses more (AGENTS.md, "Baileys on workerd"), and Baileys' pairing shim only handles counts above it
export const MIN_PASSWORD_LENGTH = 12
export const MAX_PASSWORD_LENGTH = 256

export interface StoredPassword {
	readonly hash: string
	readonly salt: string
	readonly iterations: number
	readonly secret: string // keys the session cookie; a new one ends every session
	readonly changedAt: number
}

export interface StoredAccess {
	readonly team: string
	readonly audience: string
	readonly emails: string
	readonly changedAt: number
}

export interface PageAuthState {
	readonly password: StoredPassword | null
	readonly access: StoredAccess | null
}

interface Row {
	pwHash: string | null
	pwSalt: string | null
	pwIterations: number | null
	pwSecret: string | null
	pwChangedAt: number | null
	team: string | null
	audience: string | null
	emails: string | null
	accessChangedAt: number | null
	tokenDigest: string | null
}

/** One row in the default account's database, empty until the owner changes something on the pages: the password as PBKDF2, the session secret, the Access sign-in, and the digest of the API token in force when it was saved. */
export function ensurePageAuthTable(sql: Sql): void {
	sql.run(
		'CREATE TABLE IF NOT EXISTS page_auth (id INTEGER PRIMARY KEY CHECK (id = 1), pw_hash TEXT, pw_salt TEXT, pw_iterations INTEGER, pw_secret TEXT, pw_changed_at INTEGER, team TEXT, audience TEXT, emails TEXT, access_changed_at INTEGER, token_digest TEXT)',
	)
}

const encoder = new TextEncoder()
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex')
const randomHex = (length: number): string => hex(crypto.getRandomValues(new Uint8Array(length)))
const bindingOf = async (apiToken: string): Promise<string> => hex(await digest(apiToken))

const EMPTY: PageAuthState = { password: null, access: null }

/** What is in force: a row saved under another API token counts as none, so replacing the secret is the way back in. A row with no digest (none exists in production) is bound. Nothing is deleted. */
export async function pageAuthState(sql: Sql, apiToken: string): Promise<PageAuthState> {
	const row = sql.all<Row & Record<string, string | number | null>>(
		'SELECT pw_hash AS pwHash, pw_salt AS pwSalt, pw_iterations AS pwIterations, pw_secret AS pwSecret, pw_changed_at AS pwChangedAt, team, audience, emails, access_changed_at AS accessChangedAt, token_digest AS tokenDigest FROM page_auth WHERE id = 1',
	)[0]
	if (row === undefined) return EMPTY
	if (row.tokenDigest !== null && !(await tokenMatches(await bindingOf(apiToken), row.tokenDigest))) return EMPTY
	return {
		password: row.pwHash === null ? null : { hash: row.pwHash, salt: row.pwSalt as string, iterations: row.pwIterations as number, secret: row.pwSecret as string, changedAt: row.pwChangedAt as number },
		access: row.team === null ? null : { team: row.team, audience: row.audience as string, emails: row.emails as string, changedAt: row.accessChangedAt as number },
	}
}

async function derive(password: string, salt: string, iterations: number): Promise<string> {
	const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits'])
	return hex(new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: Buffer.from(salt, 'hex'), iterations }, key, 256)))
}

export type PasswordCheck =
	| { readonly outcome: 'ok'; readonly secret: string } // the key of the session cookie: the stored secret, or the API token while no password is stored
	| { readonly outcome: 'wrong' }
	| { readonly outcome: 'wait'; readonly seconds: number }

/** Runs in the object, never in the gateway: one derivation is hundreds of milliseconds of CPU on the edge. A refusal for waiting costs no derivation. The API token is the password while none is stored. */
export async function checkPassword(sql: Sql, throttle: Throttle, password: string, now: number, apiToken: string): Promise<PasswordCheck> {
	const { password: stored } = await pageAuthState(sql, apiToken)
	if (stored === null) return (await tokenMatches(password, apiToken)) ? { outcome: 'ok', secret: apiToken } : { outcome: 'wrong' } // the installer's password is long and random, so it needs no throttle
	if (password.length > MAX_PASSWORD_LENGTH) return { outcome: 'wrong' } // no stored password is this long, so there is nothing to derive
	const seconds = throttle.begin(now)
	if (seconds > 0) return { outcome: 'wait', seconds }
	if (!(await tokenMatches(await derive(password, stored.salt, stored.iterations), stored.hash))) return { outcome: 'wrong' }
	throttle.succeed()
	return { outcome: 'ok', secret: stored.secret }
}

/** Binds the row to the API token in force. A row saved under another token is dropped first, so its half does not come back under the new one. */
async function bind(sql: Sql, apiToken: string): Promise<string> {
	const binding = await bindingOf(apiToken)
	sql.run('DELETE FROM page_auth WHERE id = 1 AND token_digest IS NOT NULL AND token_digest <> ?', binding)
	return binding
}

/** Stores the password and a new session secret, which signs everyone out. Returns the secret so the caller can sign its own browser in again. */
export async function savePassword(sql: Sql, apiToken: string, password: string, now: number): Promise<string> {
	const salt = randomHex(16)
	const secret = randomHex(32)
	const hash = await derive(password, salt, PASSWORD_ITERATIONS)
	const binding = await bind(sql, apiToken)
	sql.run(
		'INSERT INTO page_auth (id, pw_hash, pw_salt, pw_iterations, pw_secret, pw_changed_at, token_digest) VALUES (1, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET pw_hash = excluded.pw_hash, pw_salt = excluded.pw_salt, pw_iterations = excluded.pw_iterations, pw_secret = excluded.pw_secret, pw_changed_at = excluded.pw_changed_at, token_digest = excluded.token_digest',
		hash,
		salt,
		PASSWORD_ITERATIONS,
		secret,
		now,
		binding,
	)
	return secret
}

export const saveAccess = async (sql: Sql, apiToken: string, { team, audience, emails }: Omit<StoredAccess, 'changedAt'>, now: number): Promise<void> => {
	const binding = await bind(sql, apiToken)
	sql.run(
		'INSERT INTO page_auth (id, team, audience, emails, access_changed_at, token_digest) VALUES (1, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET team = excluded.team, audience = excluded.audience, emails = excluded.emails, access_changed_at = excluded.access_changed_at, token_digest = excluded.token_digest',
		team,
		audience,
		emails,
		now,
		binding,
	)
}

export const clearAccess = (sql: Sql): void => {
	sql.run('UPDATE page_auth SET team = NULL, audience = NULL, emails = NULL, access_changed_at = NULL WHERE id = 1')
}

/** What the gateway needs to decide how the pages sign in: the secret that keys the cookie when a password is stored, and the stored Access setting. Never the hash. */
export interface PagesGrant {
	readonly secret: string | null
	readonly access: { readonly team: string; readonly audience: string; readonly emails: string } | null
}

export async function pagesGrant(sql: Sql, apiToken: string): Promise<PagesGrant> {
	const { password, access } = await pageAuthState(sql, apiToken)
	return { secret: password?.secret ?? null, access: access === null ? null : { team: access.team, audience: access.audience, emails: access.emails } }
}

/** What the account page shows: when each was set, and who may sign in through Access, never the hash, the secret or the audience. */
export interface PageAuthStatus {
	readonly password: { readonly changedAt: string } | null
	readonly access: { readonly issuer: string; readonly emails: readonly string[]; readonly changedAt: string } | null
}

export async function pageAuthStatus(sql: Sql, apiToken: string): Promise<PageAuthStatus> {
	const { password, access } = await pageAuthState(sql, apiToken)
	const parsed = access === null ? null : parsePages(access)
	return {
		password: password === null ? null : { changedAt: isoTime(password.changedAt) },
		access: access === null || parsed?.mode !== 'access' ? null : { issuer: parsed.issuer, emails: parsed.emails, changedAt: isoTime(access.changedAt) },
	}
}
