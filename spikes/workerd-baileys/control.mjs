// Same spike against Node's bundled SQLite, as the control for DO SQLite timings.
import { DatabaseSync } from 'node:sqlite'
import { runSqlSpike } from './src/sqlspike.js'
const db = new DatabaseSync(':memory:')
db.exec('PRAGMA foreign_keys=ON')
const sql = {
  exec(q, ...args) {
    if (!args.length && !/^\s*(SELECT|PRAGMA|EXPLAIN)/i.test(q)) { db.exec(q); return { toArray: () => [], one: () => undefined, rowsRead: null, rowsWritten: null } }
    const st = db.prepare(q)
    if (/^\s*(SELECT|PRAGMA|EXPLAIN)/i.test(q)) { const rows = st.all(...args); return { toArray: () => rows, one: () => rows[0], rowsRead: null, rowsWritten: null } }
    const r = st.run(...args); return { toArray: () => [], one: () => undefined, rowsRead: null, rowsWritten: Number(r.changes) }
  },
  get databaseSize() { return db.prepare('SELECT page_count*page_size s FROM pragma_page_count(), pragma_page_size()').get().s }
}
const storage = { transactionSync(fn) { db.exec('BEGIN'); fn(); db.exec('COMMIT') } }
const out = runSqlSpike(sql, storage, Number(process.argv[2] || 100000))
for (const [k, v] of Object.entries(out)) console.log(k, JSON.stringify(v).slice(0, 200))
