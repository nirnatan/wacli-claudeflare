import { runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { FTS_ALLOWANCE, inList, Sql } from '../src/db/sql'

const withSql = <T>(fn: (sql: SqlStorage) => T): Promise<T> => {
	const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(`sql-test-${crypto.randomUUID()}`))
	return runInDurableObject(stub, (_instance, state) => fn(state.storage.sql))
}

const idsIn = <T extends string | number>(sql: SqlStorage, values: readonly T[]): T[] => {
	const list = inList('id', values)
	return sql.exec<{ id: T }>(`SELECT id FROM t WHERE ${list.sql} ORDER BY id`, ...list.args).toArray().map((r) => r.id)
}

describe('inList', () => {
	it('selects 5,000 rows by id although a statement binds at most 100 values', async () => {
		const ids = Array.from({ length: 5_000 }, (_, i) => i)
		const got = await withSql((sql) => {
			sql.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)')
			sql.exec('INSERT INTO t SELECT value FROM json_each(?)', JSON.stringify(Array.from({ length: 6_000 }, (_, i) => i)))
			return idsIn(sql, ids)
		})
		expect(got).toEqual(ids)
	})

	it('matches text values and an empty list', async () => {
		const got = await withSql((sql) => {
			sql.exec('CREATE TABLE t (id TEXT PRIMARY KEY)')
			sql.exec("INSERT INTO t VALUES ('a'), ('b'), ('c')")
			return { some: idsIn(sql, ['c', 'a', 'x']), none: idsIn(sql, []) }
		})
		expect(got).toEqual({ some: ['a', 'c'], none: [] })
	})

	it('shows that a hand-built placeholder list breaks past 100 values', async () => {
		const failure = await withSql((sql) => {
			sql.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)')
			const values = Array.from({ length: 101 }, (_, i) => i)
			try {
				sql.exec(`SELECT id FROM t WHERE id IN (${values.map(() => '?').join(',')})`, ...values).toArray()
			} catch (e) {
				return e instanceof Error ? e.message : String(e)
			}
			return null
		})
		expect(failure).toMatch(/too many SQL variables/)
	})
})

const withCounted = <T>(fn: (sql: Sql, storage: DurableObjectStorage) => T): Promise<T> =>
	runInDurableObject(env.ACCOUNT.getByName(`sql-counted-${crypto.randomUUID()}`), (_instance, state) => fn(new Sql(state.storage), state.storage))

describe('Sql', () => {
	it('counts the rows written and read, as the cursors report them', () =>
		withCounted((sql) => {
			expect(sql.counts).toEqual({ read: 0, written: 0, ftsAllowance: 0 })
			sql.run('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT UNIQUE)')
			const created = sql.counts.written
			expect(sql.run("INSERT INTO t (v) VALUES ('a')")).toBe(2) // the row and its unique index entry
			expect(sql.counts.written - created).toBe(2)
			const read = sql.counts.read
			expect(sql.all<{ v: string }>('SELECT v FROM t')).toEqual([{ v: 'a' }])
			expect(sql.counts.read - read).toBeGreaterThan(0)
			expect(sql.counts.written - created).toBe(2) // a read writes nothing
		}))

	it('counts a row only once it has been read, so a statement is counted to its end', () =>
		withCounted((sql) => {
			sql.run('CREATE TABLE t (id INTEGER PRIMARY KEY)')
			sql.run('INSERT INTO t SELECT value FROM json_each(?)', JSON.stringify(Array.from({ length: 10 }, (_, i) => i + 1)))
			const before = sql.counts.read
			sql.all('SELECT id FROM t')
			expect(sql.counts.read - before).toBe(10)
		}))

	it('counts the rows an INSERT … RETURNING wrote', () =>
		withCounted((sql) => {
			sql.run('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')
			const before = sql.counts.written
			expect(sql.all<{ id: number }>("INSERT INTO t (v) VALUES ('a') RETURNING id")).toEqual([{ id: 1 }])
			expect(sql.counts.written - before).toBe(1)
		}))

	it('adds the shadow-row allowance for an FTS5 write and nothing for another', () =>
		withCounted((sql) => {
			sql.run('CREATE VIRTUAL TABLE f USING fts5(text)')
			sql.run('CREATE TABLE t (id INTEGER PRIMARY KEY)')
			expect(sql.counts.ftsAllowance).toBe(0)
			sql.fts('INSERT INTO f (rowid, text) VALUES (1, ?)', 'hello')
			sql.run('INSERT INTO t DEFAULT VALUES')
			expect(sql.counts.ftsAllowance).toBe(FTS_ALLOWANCE)
			expect(FTS_ALLOWANCE).toBe(2)
		}))

	it('charges the allowance for every entry a bulk FTS5 write makes', () =>
		withCounted((sql) => {
			sql.run('CREATE VIRTUAL TABLE f USING fts5(text)')
			sql.fts('INSERT INTO f (rowid, text) SELECT value, ? FROM json_each(?)', 'hello', JSON.stringify([1, 2, 3, 4]))
			expect(sql.counts.ftsAllowance).toBe(4 * FTS_ALLOWANCE)
		}))

	it('rolls a transaction back when the body throws, and returns what the body returns', () =>
		withCounted((sql) => {
			sql.run('CREATE TABLE t (id INTEGER PRIMARY KEY)')
			expect(sql.transaction(() => sql.run('INSERT INTO t DEFAULT VALUES'))).toBe(1)
			expect(() =>
				sql.transaction(() => {
					sql.run('INSERT INTO t DEFAULT VALUES')
					throw new Error('stop')
				}),
			).toThrow('stop')
			expect(sql.all<{ n: number }>('SELECT count(*) AS n FROM t')[0]?.n).toBe(1)
		}))

	it('reports the size of the database', () =>
		withCounted((sql) => {
			const empty = sql.databaseSize
			sql.run('CREATE TABLE t (v TEXT)')
			sql.run('INSERT INTO t SELECT hex(randomblob(1000)) FROM json_each(?)', JSON.stringify(Array.from({ length: 200 }, (_, i) => i)))
			expect(sql.databaseSize).toBeGreaterThan(empty)
		}))
})
