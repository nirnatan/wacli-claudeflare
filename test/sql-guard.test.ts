import { describe, expect, it } from 'vitest'

const sources = import.meta.glob<string>(['../src/**/*.ts', '!../src/gen/**'], { eager: true, query: '?raw', import: 'default' })

// Rows written count toward a daily allowance of 100,000 for the whole Cloudflare account, so every statement goes through Sql (src/db/sql.ts), which counts them.
const DIRECT_STORAGE_CALLS: [string, RegExp][] = [
	['sql.exec, also on a destructured sql', /\bsql\.exec\(/],
	['the storage sql property', /\bstorage\.sql\b/],
	['sql destructured from storage', /\{[^}]*\bsql\b[^}]*\}\s*=\s*[\w.#]*storage\b/],
	['transactionSync', /\btransactionSync\(/],
	['the async storage transaction', /\bstorage\.transaction\(/],
	['the key-value API', /\bstorage\.(?:get|put|delete|deleteAll|list)\(/],
]

const offending = (text: string): string[] => DIRECT_STORAGE_CALLS.filter(([, pattern]) => pattern.test(text)).map(([name]) => name)

describe('SQL in src/', () => {
	it('never touches storage except through the counting Sql in src/db/sql.ts', () => {
		const offenders = Object.entries(sources)
			.filter(([path]) => path !== '../src/db/sql.ts')
			.filter(([, text]) => offending(text).length > 0)
			.map(([path]) => path)
		expect(offenders, 'run statements with Sql (src/db/sql.ts), which counts rows read and written').toEqual([])
	})

	it.each([
		['this.#storage.sql.exec("SELECT 1")', 'sql.exec, also on a destructured sql'],
		['const { sql } = storage; sql.exec("SELECT 1")', 'sql destructured from storage'],
		['const { sql } = this.ctx.storage', 'sql destructured from storage'],
		['const db = ctx.storage.sql', 'the storage sql property'],
		['state.storage.transactionSync(() => 1)', 'transactionSync'],
		['await ctx.storage.transaction(async () => 1)', 'the async storage transaction'],
		['await this.ctx.storage.put("k", 1)', 'the key-value API'],
		['await storage.get("k")', 'the key-value API'],
		['await storage.delete("k")', 'the key-value API'],
		['await storage.deleteAll()', 'the key-value API'],
	])('finds %s', (line, name) => {
		expect(offending(line)).toContain(name)
	})

	it('leaves the counting Sql\'s own calls and a RegExp exec alone', () => {
		expect(offending('sql.all("SELECT 1"); sql.run("DELETE FROM t"); sql.transaction(() => 1); /x/.exec(text); new Sql(ctx.storage)')).toEqual([])
	})
})
