import { describe, expect, it } from 'vitest'

const sources = import.meta.glob<string>(['../src/**/*.ts', '!../src/gen/**'], { eager: true, query: '?raw', import: 'default' })

// Rows written count toward a daily allowance of 100,000 for the whole Cloudflare account, so every statement goes through Sql (src/db/sql.ts), which counts them.
const DIRECT_STORAGE_CALLS = [/\.sql\.exec\(/, /\btransactionSync\(/]

describe('SQL in src/', () => {
	it('never runs a statement except through the counting Sql in src/db/sql.ts', () => {
		const offenders = Object.entries(sources)
			.filter(([path]) => path !== '../src/db/sql.ts')
			.filter(([, text]) => DIRECT_STORAGE_CALLS.some((pattern) => pattern.test(text)))
			.map(([path]) => path)
		expect(offenders, 'run statements with Sql (src/db/sql.ts), which counts rows read and written').toEqual([])
	})

	it('finds the direct calls it guards against', () => {
		const text = 'this.#storage.sql.exec("SELECT 1"); storage.transactionSync(() => 1)'
		expect(DIRECT_STORAGE_CALLS.filter((pattern) => pattern.test(text))).toHaveLength(2)
	})
})
