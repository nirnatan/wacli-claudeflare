import { DEFAULT_ACCOUNT } from './account-name'
import type { Sql } from './db/sql'
import { tokenMatches } from './http'
import { AGENT_SCOPES, SEND_KEY_SCOPES } from './scopes'
import type { Scope } from './scopes'

/** `wa_` and 32 random bytes in base64url without padding. The shape alone decides whether a bearer is worth an object call. */
export const API_KEY_SHAPE = /^wa_[A-Za-z0-9_-]{43}$/

export const KEY_CACHE_MS = 30_000

const toHex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')

export async function sha256Hex(value: string): Promise<string> {
	return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))))
}

export function newApiKey(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32))
	return `wa_${btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`
}

export interface StoredKey {
	readonly hash: string
	readonly createdAt: number
	readonly send: boolean // the owner's choice when the key was made; changing it means rotating
}

/** What the gateway needs to judge a bearer. */
export type KeyGrant = Pick<StoredKey, 'hash' | 'send'>

/** One row in the default account's database: only the key's SHA-256 is kept, so the key can be shown once and never read back. */
export function ensureApiKeyTable(sql: Sql): void {
	sql.run('CREATE TABLE IF NOT EXISTS api_key (id INTEGER PRIMARY KEY CHECK (id = 1), hash TEXT NOT NULL, created_at INTEGER NOT NULL, send INTEGER NOT NULL)')
}

export function storedKey(sql: Sql): StoredKey | null {
	const row = sql.all<{ hash: string; createdAt: number; send: number }>('SELECT hash, created_at AS createdAt, send FROM api_key WHERE id = 1')[0]
	return row === undefined ? null : { hash: row.hash, createdAt: row.createdAt, send: row.send === 1 }
}

export const saveKey = (sql: Sql, { hash, createdAt, send }: StoredKey): void => {
	sql.run('INSERT INTO api_key (id, hash, created_at, send) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET hash = excluded.hash, created_at = excluded.created_at, send = excluded.send', hash, createdAt, send ? 1 : 0)
}

export const deleteKey = (sql: Sql): void => {
	sql.run('DELETE FROM api_key')
}

// The gateway asks the default account which key is stored, at most once in KEY_CACHE_MS per isolate, absence included.
let cache: { readonly grant: KeyGrant | null; readonly expires: number } | undefined
let inflight: Promise<KeyGrant | null> | undefined
let generation = 0

/** Drops what this isolate knows, so the isolate that rotated or revoked the key refuses the old one at once. Other isolates learn within KEY_CACHE_MS. */
export function forgetStoredKey(): void {
	generation += 1
	cache = undefined
	inflight = undefined
}

function storedGrant(env: Env): Promise<KeyGrant | null> {
	if (cache !== undefined && Date.now() < cache.expires) return Promise.resolve(cache.grant)
	if (inflight !== undefined) return inflight // a burst shares one call
	const asked = generation
	const request = env.ACCOUNT.getByName(DEFAULT_ACCOUNT).apiKeyGrant().then(
		(grant) => {
			if (asked === generation) {
				cache = { grant, expires: Date.now() + KEY_CACHE_MS }
				inflight = undefined
			}
			return grant
		},
		(err: unknown) => {
			if (asked === generation) inflight = undefined // a failure is not cached
			throw err
		},
	)
	inflight = request
	return request
}

/** The scopes the bearer carries as the generated key, none when it is not that key. A bearer without the key's shape costs no object call. */
export async function generatedKeyScopes(env: Env, presented: string): Promise<readonly Scope[]> {
	if (!API_KEY_SHAPE.test(presented)) return []
	const grant = await storedGrant(env)
	if (grant === null || !(await tokenMatches(await sha256Hex(presented), grant.hash))) return []
	return grant.send ? SEND_KEY_SCOPES : AGENT_SCOPES
}
