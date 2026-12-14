import { it } from 'vitest'
import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { realConsole } from '../src/log' // the console guard drops a plain console.log

type Counter = { written: () => number; reset: () => void; exec: (sql: string, ...b: SqlStorageValue[]) => void }

function counting(storage: DurableObjectStorage): Counter {
	let cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = []
	return {
		written: () => cursors.reduce((n, c) => { c.toArray(); return n + c.rowsWritten }, 0),
		reset: () => { cursors = [] },
		exec: (q, ...b) => { const c = storage.sql.exec(q, ...b); cursors.push(c); c.toArray() },
	}
}

// Rows written for one message in the lean schema: one message row, one FTS5 entry, one chat update.
it('measures rows written by the lean schema', async () => {
	const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(`rows-${crypto.randomUUID()}`))
	const out = await runInDurableObject(stub, (_i, state) => {
		const c = counting(state.storage)
		const r: Record<string, number> = {}
		const m = (label: string, fn: () => void) => { c.reset(); fn(); r[label] = c.written() }
		c.exec('CREATE TABLE lean_chats (jid TEXT PRIMARY KEY, name TEXT, last_ts INTEGER)')
		c.exec('CREATE TABLE lean_messages (chat_jid TEXT NOT NULL, msg_id TEXT NOT NULL, ts INTEGER NOT NULL, sender TEXT, from_me INTEGER, text TEXT, PRIMARY KEY (chat_jid, msg_id))')
		c.exec("CREATE VIRTUAL TABLE lean_fts USING fts5(text, content='lean_messages', content_rowid='rowid')")
		c.exec('CREATE VIRTUAL TABLE plain_fts USING fts5(text)')
		c.exec("CREATE VIRTUAL TABLE contentless_fts USING fts5(text, content='')")
		c.exec("INSERT INTO lean_chats VALUES ('111@s.whatsapp.net','Alice',0)")
		m('lean: messages row only', () => c.exec('INSERT INTO lean_messages VALUES (?,?,?,?,?,?)', '111@s.whatsapp.net', 'L0', 1, 'x', 0, 'hello there how are you'))
		m('lean: FTS5 external-content insert only', () => c.exec('INSERT INTO lean_fts(rowid, text) VALUES (last_insert_rowid(), ?)', 'hello there how are you'))
		m('lean: plain FTS5 insert, 5 tokens', () => c.exec('INSERT INTO plain_fts(text) VALUES (?)', 'hello there how are you'))
		m('lean: plain FTS5 insert, 60 tokens', () => c.exec('INSERT INTO plain_fts(text) VALUES (?)', Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ')))
		m('lean: contentless FTS5 insert', () => c.exec('INSERT INTO contentless_fts(rowid, text) VALUES (1, ?)', 'hello there how are you'))
		m('lean: chat last_ts update', () => c.exec('UPDATE lean_chats SET last_ts=? WHERE jid=?', 5, '111@s.whatsapp.net'))
		m('lean: full message (row + fts + chat)', () => {
			c.exec('INSERT INTO lean_messages VALUES (?,?,?,?,?,?)', '111@s.whatsapp.net', 'L1', 2, 'x', 0, 'hello there how are you')
			c.exec('INSERT INTO lean_fts(rowid, text) VALUES (last_insert_rowid(), ?)', 'hello there how are you')
			c.exec('UPDATE lean_chats SET last_ts=? WHERE jid=?', 6, '111@s.whatsapp.net')
		})
		m('lean: 100 messages in one transaction', () => state.storage.transactionSync(() => {
			for (let i = 0; i < 100; i++) {
				c.exec('INSERT INTO lean_messages VALUES (?,?,?,?,?,?)', '111@s.whatsapp.net', `B${i}`, 10 + i, 'x', 0, `message number ${i} with some words`)
				c.exec('INSERT INTO lean_fts(rowid, text) VALUES (last_insert_rowid(), ?)', `message number ${i} with some words`)
			}
			c.exec('UPDATE lean_chats SET last_ts=? WHERE jid=?', 200, '111@s.whatsapp.net')
		}))
		const shadow = () => ['plain_fts_data', 'plain_fts_idx', 'plain_fts_docsize', 'plain_fts_content'].map((t) => state.storage.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${t}`).one().n)
		const before = shadow()
		c.exec('INSERT INTO plain_fts(text) VALUES (?)', 'one more message to index here')
		const after = shadow()
		r['plain FTS5 shadow rows added by one autocommit insert (data,idx,docsize,content)'] = Number(after.map((a, i) => a - (before[i] ?? 0)).join(''))
		return r
	})
	realConsole.log(`ROWS_WRITTEN ${JSON.stringify(out, null, 1)}`)
})
