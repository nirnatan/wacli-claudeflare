import { parsePages } from './auth'
import type { Sql } from './db/sql'
import { tokenMatches } from './http'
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
}

/** One row in the default account's database, empty until the owner changes something on the pages: the password as PBKDF2, the session secret, and the Access sign-in. */
export function ensurePageAuthTable(sql: Sql): void {
	sql.run(
		'CREATE TABLE IF NOT EXISTS page_auth (id INTEGER PRIMARY KEY CHECK (id = 1), pw_hash TEXT, pw_salt TEXT, pw_iterations INTEGER, pw_secret TEXT, pw_changed_at INTEGER, team TEXT, audience TEXT, emails TEXT, access_changed_at INTEGER)',
	)
}

export function pageAuthState(sql: Sql): PageAuthState {
	const row = sql.all<Row & Record<string, string | number | null>>(
		'SELECT pw_hash AS pwHash, pw_salt AS pwSalt, pw_iterations AS pwIterations, pw_secret AS pwSecret, pw_changed_at AS pwChangedAt, team, audience, emails, access_changed_at AS accessChangedAt FROM page_auth WHERE id = 1',
	)[0]
	if (row === undefined) return { password: null, access: null }
	return {
		password: row.pwHash === null ? null : { hash: row.pwHash, salt: row.pwSalt as string, iterations: row.pwIterations as number, secret: row.pwSecret as string, changedAt: row.pwChangedAt as number },
		access: row.team === null ? null : { team: row.team, audience: row.audience as string, emails: row.emails as string, changedAt: row.accessChangedAt as number },
	}
}

const encoder = new TextEncoder()
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex')
const randomHex = (length: number): string => hex(crypto.getRandomValues(new Uint8Array(length)))

async function derive(password: string, salt: string, iterations: number): Promise<string> {
	const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits'])
	return hex(new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: Buffer.from(salt, 'hex'), iterations }, key, 256)))
}

export type PasswordCheck =
	| { readonly outcome: 'ok'; readonly secret: string | null } // null: the initial password matched, and no session secret is stored
	| { readonly outcome: 'wrong' }
	| { readonly outcome: 'wait'; readonly seconds: number }
	| { readonly outcome: 'unset' }

/** Runs in the object, never in the gateway: one derivation is hundreds of milliseconds of CPU on the edge. A refusal for waiting costs no derivation. `initial` is the password that works while none is stored. */
export async function checkPassword(sql: Sql, throttle: Throttle, password: string, now: number, initial: string | null): Promise<PasswordCheck> {
	const { password: stored } = pageAuthState(sql)
	if (stored === null) {
		if (initial === null) return { outcome: 'unset' }
		return (await tokenMatches(password, initial)) ? { outcome: 'ok', secret: null } : { outcome: 'wrong' } // the installer's password is long and random, so it needs no throttle
	}
	if (password.length > MAX_PASSWORD_LENGTH) return { outcome: 'wrong' } // no stored password is this long, so there is nothing to derive
	const seconds = throttle.begin(now)
	if (seconds > 0) return { outcome: 'wait', seconds }
	if (!(await tokenMatches(await derive(password, stored.salt, stored.iterations), stored.hash))) return { outcome: 'wrong' }
	throttle.succeed()
	return { outcome: 'ok', secret: stored.secret }
}

/** Stores the password and a new session secret, which signs everyone out. Returns the secret so the caller can sign its own browser in again. */
export async function savePassword(sql: Sql, password: string, now: number): Promise<string> {
	const salt = randomHex(16)
	const secret = randomHex(32)
	const hash = await derive(password, salt, PASSWORD_ITERATIONS)
	sql.run(
		'INSERT INTO page_auth (id, pw_hash, pw_salt, pw_iterations, pw_secret, pw_changed_at) VALUES (1, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET pw_hash = excluded.pw_hash, pw_salt = excluded.pw_salt, pw_iterations = excluded.pw_iterations, pw_secret = excluded.pw_secret, pw_changed_at = excluded.pw_changed_at',
		hash,
		salt,
		PASSWORD_ITERATIONS,
		secret,
		now,
	)
	return secret
}

export const saveAccess = (sql: Sql, { team, audience, emails }: Omit<StoredAccess, 'changedAt'>, now: number): void => {
	sql.run(
		'INSERT INTO page_auth (id, team, audience, emails, access_changed_at) VALUES (1, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET team = excluded.team, audience = excluded.audience, emails = excluded.emails, access_changed_at = excluded.access_changed_at',
		team,
		audience,
		emails,
		now,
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

export function pagesGrant(sql: Sql): PagesGrant {
	const { password, access } = pageAuthState(sql)
	return { secret: password?.secret ?? null, access: access === null ? null : { team: access.team, audience: access.audience, emails: access.emails } }
}

/** What the account page shows: when each was set, and who may sign in through Access, never the hash, the secret or the audience. */
export interface PageAuthStatus {
	readonly password: { readonly changedAt: string } | null
	readonly access: { readonly issuer: string; readonly emails: readonly string[]; readonly changedAt: string } | null
}

export function pageAuthStatus(sql: Sql): PageAuthStatus {
	const { password, access } = pageAuthState(sql)
	const parsed = access === null ? null : parsePages(access)
	return {
		password: password === null ? null : { changedAt: isoTime(password.changedAt) },
		access: access === null || parsed?.mode !== 'access' ? null : { issuer: parsed.issuer, emails: parsed.emails, changedAt: isoTime(access.changedAt) },
	}
}
