import { schema, fts, triggers } from './gen/schema.js'
// wacli's own queries, copied from internal/store/search.go and messages.go at 78c5713
const cols = `m.rowid, m.chat_jid, COALESCE(c.name,''), m.msg_id, COALESCE(m.sender_jid,''), COALESCE(m.sender_name,''), m.ts, m.from_me, COALESCE(m.text,''), COALESCE(m.display_text,''), COALESCE(m.media_type,''), CASE WHEN s.msg_id IS NULL THEN 0 ELSE 1 END, (SELECT COUNT(*) FROM message_receipts r WHERE r.chat_jid = m.chat_jid AND r.msg_id = m.msg_id)`
const ftsQuery = `SELECT ${cols}, snippet(messages_fts, 0, '[', ']', '…', 12), bm25(messages_fts)
  FROM messages_fts JOIN messages m ON messages_fts.rowid = m.rowid
  LEFT JOIN chats c ON c.jid = m.chat_jid
  LEFT JOIN starred s ON s.chat_jid = m.chat_jid AND s.msg_id = m.msg_id
  WHERE messages_fts MATCH ? AND m.deleted_at IS NULL AND m.chat_jid = ? AND m.ts > ?
  ORDER BY bm25(messages_fts), m.rowid DESC LIMIT ?`
const likeQuery = `SELECT ${cols} FROM messages m LEFT JOIN chats c ON c.jid = m.chat_jid
  LEFT JOIN starred s ON s.chat_jid = m.chat_jid AND s.msg_id = m.msg_id
  WHERE m.deleted_at IS NULL AND (LOWER(m.text) LIKE LOWER(?) ESCAPE '\\' OR LOWER(m.display_text) LIKE LOWER(?) ESCAPE '\\')
  ORDER BY m.ts DESC, m.rowid DESC LIMIT ?`
const words = ['invoice', 'dinner', 'flight', 'meeting', 'שלום', 'בוקר', 'project', 'tomorrow', 'photo', 'thanks', 'café', 'budget', '🎉', 'deadline', 'report']
export function runSqlSpike(sql, storage, n) {
  const out = {}
  const step = (name, fn) => { const t = Date.now(); try { out[name] = { ok: true, ...(fn() || {}) } } catch (e) { out[name] = { ok: false, error: String(e).slice(0, 300) } } out[name].ms = Date.now() - t }
  step('schema', () => { sql.exec(schema) })
  step('fts5_create', () => { sql.exec(fts) })
  step('fts_triggers', () => { sql.exec(triggers) })
  step('pragma_wal', () => ({ rows: sql.exec('PRAGMA journal_mode=WAL').toArray() }))
  step('pragma_fk', () => ({ rows: sql.exec('PRAGMA foreign_keys').toArray() }))
  step('insert', () => {
    sql.exec(`INSERT OR IGNORE INTO chats(jid, kind, name) VALUES ('1@s.whatsapp.net','dm','Alice'), ('2@g.us','group','Team')`)
    let written = 0
    storage.transactionSync(() => {
      for (let i = 0; i < n; i++) {
        let text = Array.from({ length: 12 }, (_, k) => 'w' + ((Math.imul(i + 1, 2654435761) >>> 0) * (k + 1) % 20011 % (k < 6 ? 300 : 20000))).join(' ')
        if (i % 50 === 0) text += ' invoice'
        if (i % 70 === 0) text += ' dinner'
        if (i % 200 === 0) text += ' שלום'
        if (i % 300 === 0) text += ' café'
        if (i % 100 === 0) text += ' deadline'
        const c = sql.exec(`INSERT OR IGNORE INTO messages(chat_jid, chat_name, msg_id, sender_jid, sender_name, ts, from_me, text, display_text) VALUES (?,?,?,?,?,?,?,?,?)`,
          i % 2 ? '1@s.whatsapp.net' : '2@g.us', i % 2 ? 'Alice' : 'Team', 'MSG' + i, 'x@s.whatsapp.net', 'Bob', 1700000000 + i, i % 3 === 0 ? 1 : 0, text, text)
        written += c.rowsWritten
      }
    })
    return { rows: n, rowsWritten: written }
  })
  const q = (name, query, ...args) => step(name, () => { const c = sql.exec(query, ...args); const rows = c.toArray(); return { count: rows.length, rowsRead: c.rowsRead, first: rows[0] && Object.values(rows[0]).slice(-2) } })
  q('fts_search_two_words', ftsQuery, '"invoice" "dinner"', '2@g.us', 0, 50)
  q('fts_search_hebrew', ftsQuery, '"שלום"', '1@s.whatsapp.net', 0, 50)
  q('fts_search_accent', ftsQuery, '"cafe"', '1@s.whatsapp.net', 0, 50)
  q('fts_search_common_token', ftsQuery, '"w7"', '2@g.us', 0, 50)
  const noFilter = ftsQuery.replace(' AND m.chat_jid = ? AND m.ts > ?', '')
  q('fts_nofilter_two_words', noFilter, '"invoice" "dinner"', 50)
  q('fts_nofilter_common_token', noFilter, '"w7"', 50)
  const forced = ftsQuery.replace('AND m.chat_jid = ?', 'AND +m.chat_jid = ?').replace('AND m.ts > ?', 'AND +m.ts > ?')
  q('fts_forced_fts_first_two_words', forced, '"invoice" "dinner"', '2@g.us', 0, 50)
  q('fts_forced_fts_first_common', forced, '"w7"', '2@g.us', 0, 50)
  step('plan_wacli_query', () => ({ plan: sql.exec('EXPLAIN QUERY PLAN ' + ftsQuery, '"w7"', '2@g.us', 0, 50).toArray().map(r => r.detail) }))
  q('like_search', likeQuery, '%deadline%', '%deadline%', 50)
  step('fk_cascade', () => { sql.exec(`INSERT INTO chats(jid, kind) VALUES ('tmp@s.whatsapp.net','dm')`); sql.exec(`INSERT INTO messages(chat_jid,msg_id,ts,from_me,text) VALUES ('tmp@s.whatsapp.net','T1',1,0,'zzzcascade')`); sql.exec(`DELETE FROM chats WHERE jid='tmp@s.whatsapp.net'`); return { leftInMessages: sql.exec(`SELECT count(*) n FROM messages WHERE msg_id='T1'`).one().n, leftInFts: sql.exec(`SELECT count(*) n FROM messages_fts WHERE messages_fts MATCH '"zzzcascade"'`).one().n } })
  step('fts_update_trigger', () => { sql.exec(`UPDATE messages SET text='uniquetokenxyz' WHERE msg_id='MSG5'`); return { hits: sql.exec(`SELECT count(*) n FROM messages_fts WHERE messages_fts MATCH '"uniquetokenxyz"'`).one().n } })
  step('trigram_tokenizer', () => { sql.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS tri USING fts5(x, tokenize='trigram')`); sql.exec(`INSERT INTO tri(x) VALUES ('whatsapp message')`); return { hits: sql.exec(`SELECT count(*) n FROM tri WHERE tri MATCH 'tsapp'`).one().n } })
  step('sqlite_version', () => sql.exec('SELECT sqlite_version() v').one())
  out.databaseSizeBytes = sql.databaseSize
  return out
}
