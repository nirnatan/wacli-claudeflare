import type { Sql } from './db/sql'
import { deploymentAuth } from './deployment-auth'
import { digest, tokenMatches } from './http'
import { isoTime } from './read/time'
import { AGENT_SCOPES, SEND_KEY_SCOPES } from './scopes'
import type { Scope } from './scopes'

/** `wa_` and 32 random bytes in base64url without padding. The shape alone decides whether a bearer is worth an object call. */
export const API_KEY_SHAPE = /^wa_[A-Za-z0-9_-]{43}$/

export const sha256Hex = async (value: string): Promise<string> => Buffer.from(await digest(value)).toString('hex')

export const newApiKey = (): string => `wa_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')}`

export interface StoredKey {
	readonly hash: string
	readonly createdAt: number
	readonly send: boolean // the owner's choice when the key was made; changing it means rotating
}

/** One row in an account's database, read only on the default account: only the key's SHA-256 is kept, so the key can be shown once and never read back. */
export function ensureApiKeyTable(sql: Sql): void {
	sql.run('CREATE TABLE IF NOT EXISTS api_key (id INTEGER PRIMARY KEY CHECK (id = 1), hash TEXT NOT NULL, created_at INTEGER NOT NULL, send INTEGER NOT NULL)')
}

export function storedKey(sql: Sql): StoredKey | null {
	const row = sql.all<{ hash: string; createdAt: number; send: number }>('SELECT hash, created_at AS createdAt, send FROM api_key WHERE id = 1')[0]
	return row === undefined ? null : { hash: row.hash, createdAt: row.createdAt, send: row.send === 1 }
}

/** What the account page shows of the key: when it was made and whether it may send, never the hash. */
export function apiKeyStatus(sql: Sql): { createdAt: string; send: boolean } | null {
	const key = storedKey(sql)
	return key === null ? null : { createdAt: isoTime(key.createdAt), send: key.send }
}

export const saveKey = (sql: Sql, { hash, createdAt, send }: StoredKey): void => {
	sql.run('INSERT INTO api_key (id, hash, created_at, send) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET hash = excluded.hash, created_at = excluded.created_at, send = excluded.send', hash, createdAt, send ? 1 : 0)
}

export const deleteKey = (sql: Sql): void => {
	sql.run('DELETE FROM api_key')
}

/** The scopes the bearer carries as the generated key, none when it is not that key. A bearer without the key's shape costs no object call. */
export async function generatedKeyScopes(env: Env, presented: string): Promise<readonly Scope[]> {
	if (!API_KEY_SHAPE.test(presented)) return []
	const { key: grant } = await deploymentAuth(env)
	if (grant === null || !(await tokenMatches(await sha256Hex(presented), grant.hash))) return []
	return grant.send ? SEND_KEY_SCOPES : AGENT_SCOPES
}
