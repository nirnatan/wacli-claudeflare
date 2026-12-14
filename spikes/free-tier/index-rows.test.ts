import { it } from 'vitest'
import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { realConsole } from '../src/log' // the console guard drops a plain console.log

// What each index, guarded write and FTS5 entry adds to cursor.rowsWritten, for the lean store in PLAN.md.
it('measures rows written per index', async () => {
	const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(`lean-${crypto.randomUUID()}`))
	const out = await runInDurableObject(stub, (_i, state) => {
		const sql = state.storage.sql
		const w = (q: string, ...b: SqlStorageValue[]) => { const c = sql.exec(q, ...b); c.toArray(); return c.rowsWritten }
		const r: Record<string, number> = {}
		w('CREATE TABLE t0 (id INTEGER PRIMARY KEY, chat_id INTEGER, wa_id TEXT, ts INTEGER, text TEXT)')
		w('CREATE TABLE t1 (id INTEGER PRIMARY KEY, chat_id INTEGER, wa_id TEXT, ts INTEGER, text TEXT, UNIQUE(chat_id, wa_id))')
		w('CREATE TABLE t2 (id INTEGER PRIMARY KEY, chat_id INTEGER, wa_id TEXT, ts INTEGER, text TEXT, UNIQUE(chat_id, wa_id))')
		w('CREATE INDEX t2_ts ON t2(chat_id, ts)')
		w("CREATE VIRTUAL TABLE f USING fts5(text, content='t2', content_rowid='id')")
		w('CREATE TABLE chats (id INTEGER PRIMARY KEY, last_ts INTEGER)')
		w('INSERT INTO chats VALUES (1, 0)')
		r.noIndex = w('INSERT INTO t0 (chat_id, wa_id, ts, text) VALUES (1, ?, 1, ?)', 'A', 'hello there')
		r.oneUnique = w('INSERT INTO t1 (chat_id, wa_id, ts, text) VALUES (1, ?, 1, ?)', 'A', 'hello there')
		r.twoIndexes = w('INSERT INTO t2 (chat_id, wa_id, ts, text) VALUES (1, ?, 1, ?)', 'A', 'hello there')
		r.ftsInsert = w('INSERT INTO f(rowid, text) VALUES (last_insert_rowid(), ?)', 'hello there')
		r.upsertSameNoop = w('INSERT INTO t2 (chat_id, wa_id, ts, text) VALUES (1, ?, 1, ?) ON CONFLICT(chat_id, wa_id) DO NOTHING', 'A', 'hello there')
		r.upsertSameWhereFalse = w('INSERT INTO t2 (chat_id, wa_id, ts, text) VALUES (1, ?, 1, ?) ON CONFLICT(chat_id, wa_id) DO UPDATE SET text = excluded.text WHERE text IS NOT excluded.text', 'A', 'hello there')
		r.updateNonIndexed = w("UPDATE t2 SET text = 'x' WHERE chat_id = 1 AND wa_id = 'A'")
		r.chatUpdate = w('UPDATE chats SET last_ts = 5 WHERE id = 1')
		r.chatUpdateGuardedNoop = w('UPDATE chats SET last_ts = 5 WHERE id = 1 AND last_ts < 5')
		r.hundredTwoIndexesPlusFts = (() => {
			let n = 0
			state.storage.transactionSync(() => {
				for (let i = 0; i < 100; i++) {
					n += w('INSERT INTO t2 (chat_id, wa_id, ts, text) VALUES (1, ?, ?, ?)', `B${i}`, i, `message ${i} words`)
					n += w('INSERT INTO f(rowid, text) VALUES (last_insert_rowid(), ?)', `message ${i} words`)
				}
				n += w('UPDATE chats SET last_ts = 200 WHERE id = 1')
			})
			return n
		})()
		return r
	})
	realConsole.log(`INDEX_ROWS ${JSON.stringify(out)}`)
})
