import { runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'

const withSql = <T>(fn: (sql: SqlStorage) => T): Promise<T> => {
	const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(`limits-test-${crypto.randomUUID()}`))
	return runInDurableObject(stub, (_instance, state) => fn(state.storage.sql))
}

const failureOf = (run: () => unknown): string => {
	try {
		run()
	} catch (e) {
		return e instanceof Error ? e.message : String(e)
	}
	return 'did not fail'
}

describe('Durable Object SQLite', () => {
	it('reports a failed constraint with its extended code as a suffix', async () => {
		const failures = await withSql((sql) => {
			sql.exec('CREATE TABLE parent (id INTEGER PRIMARY KEY)')
			sql.exec('CREATE TABLE child (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, parent_id INTEGER REFERENCES parent(id))')
			sql.exec("INSERT INTO child (id, name) VALUES (1, 'a')")
			return {
				unique: failureOf(() => sql.exec("INSERT INTO child (name) VALUES ('a')")),
				notNull: failureOf(() => sql.exec('INSERT INTO child (name) VALUES (NULL)')),
				foreignKey: failureOf(() => sql.exec("INSERT INTO child (name, parent_id) VALUES ('b', 99)")),
			}
		})
		expect(failures).toEqual({
			unique: 'UNIQUE constraint failed: child.name: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)',
			notNull: 'NOT NULL constraint failed: child.name: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_NOTNULL)',
			foreignKey: 'FOREIGN KEY constraint failed: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_FOREIGNKEY)',
		})
	})

	it('binds a JavaScript number as real, even a whole one', async () => {
		const row = await withSql((sql) => sql.exec<{ type: string }>('SELECT typeof(?) AS type', 1).one())
		expect(row.type).toBe('real')
	})

	it('keys an expression column without an alias by its source text', async () => {
		const row = await withSql((sql) => sql.exec('SELECT 1 + 1, 2 + 2 AS four').one())
		expect(row).toEqual({ '1 + 1': 2, four: 4 })
	})

	it('takes a compound SELECT of 5 terms and refuses 6', async () => {
		const compound = (terms: number) => Array.from({ length: terms }, (_, i) => `SELECT ${i} AS n`).join(' UNION ALL ')
		const got = await withSql((sql) => ({
			five: sql.exec(compound(5)).toArray().length,
			six: failureOf(() => sql.exec(compound(6)).toArray()),
		}))
		expect(got.five).toBe(5)
		expect(got.six).toBe('too many terms in compound SELECT: SQLITE_ERROR')
	})

	it('creates, writes and matches an FTS5 table', async () => {
		const ids = await withSql((sql) => {
			sql.exec('CREATE VIRTUAL TABLE docs USING fts5(body)')
			sql.exec("INSERT INTO docs (body) VALUES ('hello brave world'), ('goodbye world')")
			return sql.exec<{ rowid: number }>("SELECT rowid FROM docs WHERE docs MATCH 'brave' ORDER BY rowid").toArray().map((r) => r.rowid)
		})
		expect(ids).toEqual([1])
	})
})
