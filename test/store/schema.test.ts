import { describe, expect, it } from 'vitest'
import { ensureSchema } from '../../src/store/schema'
import golden from '../fixtures/store/schema.golden.json'
import { dumpTables, withStore } from './harness'

type Master = { type: string; name: string; sql: string | null }

const normalize = (sql: string | null): string | null =>
	sql === null ? null : sql.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim()

// FTS shadow tables and sqlite_sequence are created by SQLite itself; their parents are compared.
const ignored = (name: string): boolean => name.startsWith('messages_fts_') || name === 'sqlite_sequence'

const sorted = (rows: Master[]): Master[] =>
	rows
		.filter((m) => !ignored(m.name))
		.map((m) => ({ type: m.type, name: m.name, sql: normalize(m.sql) }))
		.sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name))

describe('store schema', () => {
	it('matches the real wacli store, object for object', async () => {
		const actual = await withStore((db, storage) => {
			ensureSchema(db)
			return sorted(storage.sql.exec<Master>('SELECT type, name, sql FROM sqlite_master').toArray())
		})
		const expected = sorted(golden.master)
		expect(actual).toEqual(expected)
		expect(actual.filter((m) => m.type === 'table')).toHaveLength(42) // 41 tables plus messages_fts, counted without its shadows
	})

	it('seeds the same rows, including all 40 schema_migrations', async () => {
		const tables = await withStore((db, storage) => {
			ensureSchema(db)
			return dumpTables(storage)
		})
		expect(tables.schema_migrations).toHaveLength(40)
		expect(tables).toEqual(golden.tables)
	})

	it('is a no-op on a second call', async () => {
		const [first, second] = await withStore((db, storage) => {
			ensureSchema(db)
			const before = dumpTables(storage)
			ensureSchema(db)
			return [before, dumpTables(storage)]
		})
		expect(second).toEqual(first)
	})
})
