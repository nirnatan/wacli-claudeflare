import type { Sql } from './db/sql'
import { deploymentAuth } from './deployment-auth'
import { digest } from './http'
import { isoTime } from './read/time'
import { AGENT_SCOPES, SEND_KEY_SCOPES } from './scopes'
import type { Scope } from './scopes'

/** `wa_` and 32 random bytes in base64url without padding. The shape alone decides whether a bearer is worth an object call. */
export const API_KEY_SHAPE = /^wa_[A-Za-z0-9_-]{43}$/

export const MAX_API_KEYS = 20
export const MAX_KEY_NAME = 40
const MIGRATED_KEY_NAME = 'First key'
const ROLLBACK_KEY_NAME = 'Key from rollback'

export const sha256Hex = async (value: string): Promise<string> => Buffer.from(await digest(value)).toString('hex')

export const newApiKey = (): string => `wa_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')}`

/** What the gateway holds of a key: its hash and what it may do. */
export interface KeyGrant {
	readonly hash: string
	readonly send: boolean
}

export interface ApiKeyStatus {
	readonly id: number
	readonly name: string
	readonly createdAt: string
	readonly send: boolean
}

/** Rows in an account's database, read only on the default account: only each key's SHA-256 is kept, so a key is shown once and never read back. */
export function ensureApiKeysTable(sql: Sql): void {
	sql.run('CREATE TABLE IF NOT EXISTS api_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE, hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, send INTEGER NOT NULL)')
	sql.transaction(() => { // the previous version's one-row table: moved, then gone, so a revoked key never comes back
		if (sql.all('SELECT 1 AS found FROM sqlite_master WHERE type = \'table\' AND name = \'api_key\'').length === 0) return
		for (const row of sql.all<{ hash: string; created_at: number; send: number }>('SELECT hash, created_at, send FROM api_key')) {
			sql.run('INSERT INTO api_keys (name, hash, created_at, send) VALUES (?, ?, ?, ?)', freeName(sql), row.hash, row.created_at, row.send) // never ignored: a key the old version made during a rollback stays, under its own name
		}
		sql.run('DROP TABLE api_key')
	})
}

/** The first of `First key`, `Key from rollback` and `Key from rollback 2`, 3, ... that no key holds. */
function freeName(sql: Sql): string {
	if (!keyNamed(sql, MIGRATED_KEY_NAME)) return MIGRATED_KEY_NAME
	for (let n = 1; ; n++) {
		const name = n === 1 ? ROLLBACK_KEY_NAME : `${ROLLBACK_KEY_NAME} ${n}`
		if (!keyNamed(sql, name)) return name
	}
}

export const keyGrants = (sql: Sql): KeyGrant[] => sql.all<{ hash: string; send: number }>('SELECT hash, send FROM api_keys').map(({ hash, send }) => ({ hash, send: send === 1 }))

/** What the account page shows of the keys, oldest first: never a hash. */
export const apiKeyStatuses = (sql: Sql): ApiKeyStatus[] =>
	sql.all<{ id: number; name: string; createdAt: number; send: number }>('SELECT id, name, created_at AS createdAt, send FROM api_keys ORDER BY id').map((row) => ({ id: row.id, name: row.name, createdAt: isoTime(row.createdAt), send: row.send === 1 }))

export const keyCount = (sql: Sql): number => (sql.all<{ n: number }>('SELECT COUNT(*) AS n FROM api_keys')[0] as { n: number }).n

export const keyNamed = (sql: Sql, name: string): boolean => sql.all('SELECT 1 AS found FROM api_keys WHERE name = ?', name).length > 0

export const insertKey = (sql: Sql, key: { name: string; hash: string; createdAt: number; send: boolean }): number =>
	(sql.all<{ id: number }>('INSERT INTO api_keys (name, hash, created_at, send) VALUES (?, ?, ?, ?) RETURNING id', key.name, key.hash, key.createdAt, key.send ? 1 : 0)[0] as { id: number }).id

/** Gives the key a new secret and a new time; its name and what it may do stay. Undefined when there is no such key. */
export const rotateKeySecret = (sql: Sql, id: number, hash: string, createdAt: number): { id: number; name: string; createdAt: number; send: boolean } | undefined => {
	const row = sql.all<{ id: number; name: string; createdAt: number; send: number }>('UPDATE api_keys SET hash = ?, created_at = ? WHERE id = ? RETURNING id, name, created_at AS createdAt, send', hash, createdAt, id)[0]
	return row === undefined ? undefined : { ...row, send: row.send === 1 }
}

/** False when there is no such key. */
export const deleteKey = (sql: Sql, id: number): boolean => sql.all('DELETE FROM api_keys WHERE id = ? RETURNING id', id).length > 0

const encoder = new TextEncoder()

/** The scopes the bearer carries as one of the generated keys, none when it is not one. A bearer without the key's shape costs no object call. */
export async function generatedKeyScopes(env: Env, presented: string): Promise<readonly Scope[]> {
	if (!API_KEY_SHAPE.test(presented)) return []
	const answer = await deploymentAuth(env)
	const keys: readonly KeyGrant[] = Array.isArray(answer.keys) ? answer.keys : [] // an object still on the previous version answers without `keys`: no key matches, as the 401 says
	const hash = encoder.encode(await sha256Hex(presented))
	let found: KeyGrant | undefined
	for (const grant of keys) if (crypto.subtle.timingSafeEqual(hash, encoder.encode(grant.hash)) && found === undefined) found = grant // every key is compared, so the time does not say which one matched
	if (found === undefined) return []
	return found.send ? SEND_KEY_SCOPES : AGENT_SCOPES
}
