import type { Sql } from './db/sql'
import { listedChatNames } from './send-policy'
import { deploymentAuth } from './deployment-auth'
import { digest } from './http'
import { isoTime } from './read/time'
import { AGENT_SCOPES, SEND_KEY_SCOPES } from './scopes'
import type { Caller, SendMode } from './scopes'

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
	readonly id: number
	readonly hash: string
	readonly send: SendMode
}

/** A chat on a key's list as the page shows it: the list row (what Remove names) and the chat's name when the store has the chat. */
export interface KeyChatStatus {
	readonly row: number
	readonly name: string | null
}

export interface ApiKeyStatus {
	readonly id: number
	readonly name: string
	readonly createdAt: string
	readonly send: SendMode
	readonly chats: KeyChatStatus[] // the list of a key that sends to listed chats; empty for any other
}

/** Rows in an account's database, read only on the default account: only each key's SHA-256 is kept, so a key is shown once and never read back. */
export function ensureApiKeysTable(sql: Sql): void {
	sql.run('CREATE TABLE IF NOT EXISTS api_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE, hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, send INTEGER NOT NULL, send_mode TEXT NOT NULL DEFAULT \'none\' CHECK (send_mode IN (\'none\', \'listed\', \'any\')))')
	sql.transaction(() => { // a table the previous version made has only `send`: a key that could send may send to the chats listed for it, which are none, and never to any chat
		if (sql.all("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'api_keys' AND sql LIKE '%send_mode%'").length > 0) return
		sql.run("ALTER TABLE api_keys ADD COLUMN send_mode TEXT NOT NULL DEFAULT 'none' CHECK (send_mode IN ('none', 'listed', 'any'))")
		sql.run("UPDATE api_keys SET send_mode = 'listed', send = 0 WHERE send = 1") // `send` stays 0 from here on: a rollback finds no key that may send
	})
	sql.transaction(() => { // the previous version's one-row table: moved, then gone, so a revoked key never comes back
		if (sql.all('SELECT 1 AS found FROM sqlite_master WHERE type = \'table\' AND name = \'api_key\'').length === 0) return
		for (const row of sql.all<{ hash: string; created_at: number; send: number }>('SELECT hash, created_at, send FROM api_key')) {
			sql.run('INSERT INTO api_keys (name, hash, created_at, send, send_mode) VALUES (?, ?, ?, 0, ?)', freeName(sql), row.hash, row.created_at, row.send === 1 ? 'listed' : 'none') // never ignored: a key the old version made during a rollback stays, under its own name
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

export const keyGrants = (sql: Sql): KeyGrant[] => sql.all<{ id: number; hash: string; send: SendMode }>('SELECT id, hash, send_mode AS send FROM api_keys')

/** What the account page shows of the keys, oldest first: never a hash. */
export const apiKeyStatuses = (sql: Sql): ApiKeyStatus[] =>
	sql.all<{ id: number; name: string; createdAt: number; send: SendMode }>('SELECT id, name, created_at AS createdAt, send_mode AS send FROM api_keys ORDER BY id').map((row) => ({
		id: row.id,
		name: row.name,
		createdAt: isoTime(row.createdAt),
		send: row.send,
		chats: row.send === 'listed' ? listedChatNames(sql, row.id) : [],
	}))

/** What a key may send, read where the command runs and not from the gateway's cache: undefined when the key no longer exists. */
export const sendModeOf = (sql: Sql, id: number): SendMode | undefined => sql.all<{ send: SendMode }>('SELECT send_mode AS send FROM api_keys WHERE id = ?', id)[0]?.send

export const keyCount = (sql: Sql): number => (sql.all<{ n: number }>('SELECT COUNT(*) AS n FROM api_keys')[0] as { n: number }).n

export const keyNamed = (sql: Sql, name: string): boolean => sql.all('SELECT 1 AS found FROM api_keys WHERE name = ?', name).length > 0

export const insertKey = (sql: Sql, key: { name: string; hash: string; createdAt: number; send: SendMode }): number =>
	(sql.all<{ id: number }>('INSERT INTO api_keys (name, hash, created_at, send, send_mode) VALUES (?, ?, ?, 0, ?) RETURNING id', key.name, key.hash, key.createdAt, key.send)[0] as { id: number }).id

/** Changes what a key may send, and drops its list when it can no longer use one. False when there is no such key. */
export const setKeySend = (sql: Sql, id: number, send: SendMode): boolean =>
	sql.transaction(() => {
		if (sql.all('UPDATE api_keys SET send_mode = ? WHERE id = ? RETURNING id', send, id).length === 0) return false
		if (send === 'none') sql.run('DELETE FROM key_chats WHERE key_id = ?', id)
		return true
	})

/** Gives the key a new secret and a new time; its name and what it may do stay. Undefined when there is no such key. */
export const rotateKeySecret = (sql: Sql, id: number, hash: string, createdAt: number): { id: number; name: string; createdAt: number; send: SendMode } | undefined =>
	sql.all<{ id: number; name: string; createdAt: number; send: SendMode }>('UPDATE api_keys SET hash = ?, created_at = ? WHERE id = ? RETURNING id, name, created_at AS createdAt, send_mode AS send', hash, createdAt, id)[0] // the list of chats stays with the key's id

/** False when there is no such key. */
export const deleteKey = (sql: Sql, id: number): boolean =>
	sql.transaction(() => {
		const found = sql.all('DELETE FROM api_keys WHERE id = ? RETURNING id', id).length > 0
		sql.run('DELETE FROM key_chats WHERE key_id = ?', id) // a revoked key's list goes with it, found or not
		return found
	})

const encoder = new TextEncoder()

const NOT_A_KEY: Caller = { scopes: [], keyId: null }

/**
 * Who a bearer is when it is one of the generated keys, found by comparing its hash with every key's. A bearer without the key's shape costs no object
 * call. The id comes from the match and from nothing a caller sends. `send` is granted only for a setting this version knows and a whole id: the answer of
 * an object still on the previous version (`send` a boolean, no `id`) is a key that reads.
 */
export async function generatedKey(env: Env, presented: string): Promise<Caller> {
	if (!API_KEY_SHAPE.test(presented)) return NOT_A_KEY
	const answer = await deploymentAuth(env)
	const keys: readonly KeyGrant[] = Array.isArray(answer.keys) ? answer.keys : [] // an object still on the previous version answers without `keys`: no key matches, as the 401 says
	const hash = encoder.encode(await sha256Hex(presented))
	let found: KeyGrant | undefined
	for (const grant of keys) if (crypto.subtle.timingSafeEqual(hash, encoder.encode(grant.hash)) && found === undefined) found = grant // every key is compared, so the time does not say which one matched
	if (found === undefined) return NOT_A_KEY
	const sends = (found.send === 'listed' || found.send === 'any') && Number.isInteger(found.id)
	return sends ? { scopes: SEND_KEY_SCOPES, keyId: found.id } : { scopes: AGENT_SCOPES, keyId: null }
}
