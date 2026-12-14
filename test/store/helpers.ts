import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { expect } from 'vitest'
import { Sql } from '../../src/db/sql'
import type { RowCounts } from '../../src/db/sql'
import { ensureChat } from '../../src/store/chats'
import { ensureStoreSchema } from '../../src/store/schema'
import { AuthStore } from '../../src/wa/auth-store'
import type { ChatId, EpochMs, NewMessage } from '../../src/store/types'

/** Runs the body inside a fresh account object with the store's tables in place and every statement counted. */
export const withStore = <T>(body: (sql: Sql, storage: DurableObjectStorage, auth: AuthStore) => T | Promise<T>): Promise<T> =>
	runInDurableObject(env.ACCOUNT.getByName(`store-${crypto.randomUUID()}`), (_instance, state) => {
		const sql = new Sql(state.storage)
		const auth = new AuthStore(sql) // the account's tables, as the Account constructor makes them: ingest reads the LID mappings Baileys stores there
		ensureStoreSchema(sql)
		return body(sql, state.storage, auth)
	})

/** The rows a body reads and writes, as the cursors count them, without the FTS5 allowance. */
export const rowsOf = <T>(sql: Sql, body: () => T): { value: T; read: number; written: number; allowance: number } => {
	const before: RowCounts = sql.counts
	const value = body()
	const after = sql.counts
	return { value, read: after.read - before.read, written: after.written - before.written, allowance: after.ftsAllowance - before.ftsAllowance }
}

export const PN = '15550001111@s.whatsapp.net'

/** One chat to put messages in. */
export const aChat = (sql: Sql, jid = PN): ChatId => ensureChat(sql, [jid], 1).row.id

/** A test's time in milliseconds; the code under test gets times only through `waTimestampMs`. */
export const ms = (value: number): EpochMs => value as EpochMs

export const text = (chatId: ChatId, waId: string, ts: number, body: string | null, extra: Partial<NewMessage> = {}): NewMessage => ({
	chatId,
	waId,
	fromMe: false,
	ts: ms(ts),
	kind: body === null ? 'image' : 'text',
	text: body,
	source: 'live',
	...extra,
})

/** A small deterministic generator, so a fixture is the same on every run. */
export const prng = (seed: number) => () => {
	seed = (seed + 0x6d2b79f5) | 0
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const terms = (body: string): string[] => body.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean) // what unicode61 with remove_diacritics makes of a text

/** Throws unless FTS5's integrity check passes and the index holds exactly the words of every message's `text` and its chat's id, and nothing else. */
export const expectIndexMatchesText = (sql: Sql): void => {
	sql.run("INSERT INTO messages_fts (messages_fts, rank) VALUES ('integrity-check', 1)")
	sql.run("CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts_vocab USING fts5vocab('messages_fts', 'instance')")
	const expected = sql
		.all<{ id: number; chatId: number; text: string | null }>('SELECT id, chat_id AS chatId, text FROM messages WHERE text IS NOT NULL')
		.flatMap((m) => terms(m.text ?? '').concat(`\0${m.chatId}`).map((term) => (term.startsWith('\0') ? `chat_id ${term.slice(1)} ${m.id}` : `text ${term} ${m.id}`)))
		.sort()
	const indexed = sql
		.all<{ term: string; doc: number; col: string }>('SELECT term, doc, col FROM messages_fts_vocab')
		.map((e) => `${e.col} ${e.term} ${e.doc}`)
		.sort()
	expect(indexed).toEqual(expected)
}

export const idsOf = (rows: readonly { id: number }[]): number[] => rows.map((r) => r.id)

/**
 * Message rows made in bulk with plain SQL, as a fixture: message `i` is in chat `chatOf(i)`, at second `i` after 2025-01-01, and has the
 * text `wordOf(i)`. Ids follow the store's rule (second × 1,000,000) and every text is indexed, as insertMessage would.
 */
export const bulkMessages = (sql: Sql, chatOf: readonly ChatId[] | ((i: number) => ChatId), count: number, wordOf: (i: number) => string | null): void => {
	const base = 1_735_689_600
	const chat = typeof chatOf === 'function' ? chatOf : (i: number) => chatOf[i % chatOf.length] as ChatId
	for (let from = 0; from < count; from += 5_000) {
		const rows = Array.from({ length: Math.min(5_000, count - from) }, (_, k) => {
			const i = from + k
			return [(base + i) * 1_000_000, chat(i), `B${i}`, (base + i) * 1000, wordOf(i)]
		})
		sql.run(
			`INSERT INTO messages (id, chat_id, wa_id, from_me, ts, kind, text, source)
			SELECT value ->> 0, value ->> 1, value ->> 2, 0, value ->> 3, 'text', value ->> 4, 'live' FROM json_each(?)`,
			JSON.stringify(rows),
		)
	}
	sql.fts('INSERT INTO messages_fts (rowid, text, chat_id) SELECT id, text, chat_id FROM messages WHERE text IS NOT NULL AND id >= ?', base * 1_000_000)
}
