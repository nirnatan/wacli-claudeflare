import { it } from 'vitest'
import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { StoreDb } from '../../src/store/db'
import { ensureSchema } from '../../src/store/schema'
import { upsertMessage } from '../../src/store/messages'
import { upsertChat } from '../../src/store/chats'
import { upsertContact } from '../../src/store/contacts'

type Counter = { storage: DurableObjectStorage; written: () => number; reset: () => void; exec: (sql: string, ...b: SqlStorageValue[]) => void }

function counting(storage: DurableObjectStorage): Counter {
	let cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = []
	const sql = { exec: (q: string, ...b: SqlStorageValue[]) => { const c = storage.sql.exec(q, ...b); cursors.push(c); return c } }
	const wrapped = { sql, transactionSync: <T>(fn: () => T) => storage.transactionSync(fn) } as unknown as DurableObjectStorage
	return {
		storage: wrapped,
		written: () => cursors.reduce((n, c) => { c.toArray(); return n + c.rowsWritten }, 0),
		reset: () => { cursors = [] },
		exec: (q, ...b) => { sql.exec(q, ...b).toArray() },
	}
}

const ts = (s: number) => new Date(Date.UTC(2026, 0, 2, 3, 0, s))

it('measures rows written', async () => {
	const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(`rows-${crypto.randomUUID()}`))
	const out = await runInDurableObject(stub, (_i, state) => {
		const c = counting(state.storage)
		const db = new StoreDb(c.storage, () => ts(0))
		ensureSchema(db)
		const r: Record<string, number> = {}
		const m = (label: string, fn: () => void) => { c.reset(); fn(); r[label] = c.written() }
		m('chat upsert, new', () => upsertChat(db, '111@s.whatsapp.net', 'dm', 'Alice', ts(1)))
		m('chat upsert, existing (newer ts)', () => upsertChat(db, '111@s.whatsapp.net', 'dm', 'Alice', ts(2)))
		m('contact upsert, new', () => upsertContact(db, '111@s.whatsapp.net', '111', 'Alice', 'Alice A', 'Alice', ''))
		m('contact upsert, changed name', () => upsertContact(db, '111@s.whatsapp.net', '111', 'Alicia', 'Alice A', 'Alice', ''))
		m('contact upsert, unchanged', () => upsertContact(db, '111@s.whatsapp.net', '111', 'Alicia', 'Alice A', 'Alice', ''))
		m('message, plain text', () => upsertMessage(db, { chatJID: '111@s.whatsapp.net', chatName: 'Alice', msgID: 'M1', senderJID: '111@s.whatsapp.net', senderName: 'Alice', timestamp: ts(3), text: 'hello there how are you' }))
		m('message, same upsert again', () => upsertMessage(db, { chatJID: '111@s.whatsapp.net', chatName: 'Alice', msgID: 'M1', senderJID: '111@s.whatsapp.net', senderName: 'Alice', timestamp: ts(3), text: 'hello there how are you' }))
		m('message, plain text from me', () => upsertMessage(db, { chatJID: '111@s.whatsapp.net', msgID: 'M2', timestamp: ts(4), fromMe: true, text: 'fine thanks' }))
		m('message, quoted reply + 2 mentions', () => upsertMessage(db, { chatJID: '111@s.whatsapp.net', msgID: 'M3', senderJID: '111@s.whatsapp.net', timestamp: ts(5), text: 'reply to @222 and @333', quotedMsgID: 'M1', quotedSenderJID: '111@s.whatsapp.net', mentionedJIDs: ['222@s.whatsapp.net', '333@s.whatsapp.net'] }))
		m('message, reaction', () => upsertMessage(db, { chatJID: '111@s.whatsapp.net', msgID: 'M4', senderJID: '111@s.whatsapp.net', timestamp: ts(6), reactionToID: 'M2', reactionEmoji: '👍' }))
		m('message, edit (text changed)', () => upsertMessage(db, { chatJID: '111@s.whatsapp.net', msgID: 'M2', timestamp: ts(4), fromMe: true, text: 'fine thanks!', edited: true }))
		m('receipt row (raw insert, method not ported)', () => c.exec('INSERT INTO message_receipts(chat_jid,msg_id,recipient_jid,status,ts) VALUES (?,?,?,?,?)', '111@s.whatsapp.net', 'M2', '111@s.whatsapp.net', 'delivered', 1767322800))
		m('receipt row update (raw)', () => c.exec('UPDATE message_receipts SET status=?, ts=? WHERE chat_jid=? AND msg_id=? AND recipient_jid=?', 'read', 1767322900, '111@s.whatsapp.net', 'M2', '111@s.whatsapp.net'))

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
		m('lean: 100 messages, plain wacli upserts in one transaction', () => state.storage.transactionSync(() => {
			for (let i = 0; i < 100; i++) upsertMessage(db, { chatJID: '111@s.whatsapp.net', msgID: `W${i}`, senderJID: '111@s.whatsapp.net', timestamp: ts(10 + (i % 40)), text: `message number ${i} with some words` })
		}))
		const shadow = () => ['plain_fts_data', 'plain_fts_idx', 'plain_fts_docsize', 'plain_fts_content'].map((t) => state.storage.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${t}`).one().n)
		const before = shadow()
		c.exec('INSERT INTO plain_fts(text) VALUES (?)', 'one more message to index here')
		const after = shadow()
		r['plain FTS5 shadow rows added by one autocommit insert (data,idx,docsize,content)'] = Number(after.map((a, i) => a - (before[i] ?? 0)).join(''))
		const sizeBefore = state.storage.sql.databaseSize
		state.storage.transactionSync(() => { for (let i = 0; i < 1000; i++) upsertMessage(db, { chatJID: '111@s.whatsapp.net', msgID: `S${i}`, senderJID: '111@s.whatsapp.net', timestamp: ts(i % 50), text: `a typical short chat message number ${i} with about twelve tokens in it` }) })
		r['wacli bytes per message (1000 messages, databaseSize delta)'] = Math.round((state.storage.sql.databaseSize - sizeBefore) / 1000)
		return r
	})
	console.log('ROWS_WRITTEN', JSON.stringify(out, null, 1))
})
