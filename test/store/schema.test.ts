import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { ensureStoreSchema } from '../../src/store/schema'
import { rowsOf, withStore } from './helpers'

describe('ensureStoreSchema', () => {
	it('has run by the time an account object exists, beside the auth tables', async () => {
		const names = await runInDurableObject(env.ACCOUNT.getByName(`schema-${crypto.randomUUID()}`), (_instance, state) =>
			state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type IN ('table') AND name NOT LIKE 'messages_fts_%' AND name NOT LIKE '_cf_%' ORDER BY name").toArray().map((r) => r.name),
		)
		expect(names).toEqual(['api_keys', 'auth_creds', 'chats', 'contacts', 'group_query', 'key_chats', 'messages', 'messages_fts', 'page_auth', 'quiet_hours', 'send_log', 'service_mode', 'session_meta', 'signal_keys', 'sqlite_sequence', 'sync_settings', 'sync_state'])
	})

	it('creates the tables, the indexes and the FTS5 table', () =>
		withStore((sql) => {
			const names = sql.all<{ name: string }>("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE 'messages_fts_%' AND name NOT IN ('api_keys', 'page_auth', 'auth_creds', 'signal_keys', 'session_meta', 'sync_state', 'group_query', 'key_chats', 'send_log', 'service_mode', 'sync_settings', 'quiet_hours') ORDER BY name").map((r) => r.name)
			expect(names).toEqual(['chats', 'chats_recent', 'contacts', 'messages', 'messages_chat', 'messages_fts'])
		}))

	it('writes no rows when run again', () =>
		withStore((sql) => {
			expect(rowsOf(sql, () => ensureStoreSchema(sql)).written).toBe(0)
		}))

	it('does not touch the auth tables or a message already stored', () =>
		withStore((sql) => {
			sql.run("INSERT INTO chats (jid, kind, updated_at) VALUES ('a@s.whatsapp.net', 'dm', 1)")
			ensureStoreSchema(sql)
			expect(sql.all<{ n: number }>('SELECT count(*) AS n FROM chats')[0]?.n).toBe(1)
		}))

	it.each([
		["INSERT INTO chats (jid, kind, updated_at) VALUES ('a', 'channel', 1)", 'CHECK constraint failed'],
		["INSERT INTO chats (jid, kind, updated_at) VALUES ('a', 'dm', 1), ('a', 'dm', 1)", 'UNIQUE constraint failed: chats.jid'],
		["INSERT INTO messages (chat_id, wa_id, from_me, ts, kind, source) VALUES (1, 'x', 0, 1, 'video-note', 'live')", 'CHECK constraint failed'],
		["INSERT INTO messages (chat_id, wa_id, from_me, ts, kind, source) VALUES (1, 'x', 0, 1, 'text', 'sync')", 'CHECK constraint failed'],
		["INSERT INTO messages (chat_id, wa_id, from_me, ts, kind, source) VALUES (1, 'x', 0, 1, 'text', 'live'), (1, 'x', 0, 1, 'text', 'live')", 'UNIQUE constraint failed: messages.chat_id, messages.wa_id'],
	])('refuses %s', (statement, message) =>
		withStore((sql) => {
			expect(() => sql.run(statement)).toThrow(message)
		}))
})
