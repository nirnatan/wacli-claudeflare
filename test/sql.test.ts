import { runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { inList } from '../src/db/sql'

const withSql = <T>(fn: (sql: SqlStorage) => T): Promise<T> => {
	const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(`sql-test-${crypto.randomUUID()}`))
	return runInDurableObject(stub, (_instance, state) => fn(state.storage.sql))
}

const idsIn = (sql: SqlStorage, values: readonly (string | number)[]): number[] => {
	const list = inList('id', values)
	return sql.exec<{ id: number }>(`SELECT id FROM t WHERE ${list.sql} ORDER BY id`, ...list.args).toArray().map((r) => r.id)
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
			const list = (values: string[]) => {
				const { sql: clause, args } = inList('id', values)
				return sql.exec<{ id: string }>(`SELECT id FROM t WHERE ${clause} ORDER BY id`, ...args).toArray().map((r) => r.id)
			}
			return { some: list(['c', 'a', 'x']), none: list([]) }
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
