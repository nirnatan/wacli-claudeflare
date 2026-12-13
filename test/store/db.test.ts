import { runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { StoreDb } from '../../src/store/db'
import { classifySqlError, ConstraintError } from '../../src/store/errors'
import { withStore } from './harness'

describe('Row accessors', () => {
	const read = <T>(sql: string, map: Parameters<StoreDb['queryOne']>[2]) => withStore((db) => db.queryOne(sql, [], map) as T)

	it('reads NULL as an empty string and zero, and a number as its text', async () => {
		const got = await read('SELECT NULL AS v, 42 AS n', (r) => ({ nullText: r.string('v'), numberText: r.string('n'), nullInt: r.int('v'), nullable: r.nullableInt('v'), nullBool: r.bool('v') }))
		expect(got).toEqual({ nullText: '', numberText: '42', nullInt: 0, nullable: null, nullBool: false })
	})

	it('decodes a blob as UTF-8 text', async () => {
		expect(await read("SELECT x'68c3a9' AS b", (r) => r.string('b'))).toBe('hé')
	})

	it('parses leading digits of a text column and treats other text as zero', async () => {
		const got = await read("SELECT '12abc' AS a, 'abc' AS b", (r) => [r.int('a'), r.int('b')])
		expect(got).toEqual([12, 0])
	})

	it('refuses a blob as an integer', async () => {
		await expect(read("SELECT x'01' AS b", (r) => r.int('b'))).rejects.toThrow('column b is a blob, not an integer')
	})

	it('names a column that the result does not have', async () => {
		await expect(read('SELECT 1 AS present', (r) => r.int('absent'))).rejects.toThrow('column absent missing from result')
	})
})

describe('StoreDb', () => {
	it('defaults the clock to the wall clock', async () => {
		const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(`store-test-${crypto.randomUUID()}`))
		const before = Math.floor(Date.now() / 1000)
		const now = await runInDurableObject(stub, (_instance, state) => new StoreDb(state.storage).nowUnix())
		expect(now).toBeGreaterThanOrEqual(before)
		expect(now).toBeLessThanOrEqual(Math.floor(Date.now() / 1000))
	})

	it('counts zero for a statement that returns no row', async () => {
		expect(await withStore((db) => db.count('SELECT 1 AS n WHERE 0'))).toBe(0)
	})

	it('throws a ConstraintError without the Durable Object suffix', async () => {
		const failure = await withStore((db) => {
			db.run('CREATE TABLE t (k TEXT PRIMARY KEY)')
			db.run("INSERT INTO t VALUES ('a')")
			try {
				db.run("INSERT INTO t VALUES ('a')")
			} catch (e) {
				return e
			}
		})
		expect(failure).toBeInstanceOf(ConstraintError)
		expect((failure as Error).message).toBe('UNIQUE constraint failed: t.k')
	})
})

describe('classifySqlError', () => {
	it('keeps the text before the constraint suffix, across lines', () => {
		const e = classifySqlError(new Error('CHECK constraint failed: a\nb: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_CHECK)'))
		expect(e).toBeInstanceOf(ConstraintError)
		expect((e as Error).message).toBe('CHECK constraint failed: a\nb')
	})

	it('returns any other error unchanged', () => {
		const other = new Error('no such table: x: SQLITE_ERROR')
		expect(classifySqlError(other)).toBe(other)
	})

	it('returns a value that is not an Error unchanged', () => {
		expect(classifySqlError('boom')).toBe('boom')
		expect(classifySqlError(undefined)).toBeUndefined()
	})
})
