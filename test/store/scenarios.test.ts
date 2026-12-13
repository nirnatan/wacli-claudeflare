import { describe, expect, it } from 'vitest'
import { METHODS } from './methods'
import type { GoMethod, StoreFn } from './methods'
import type { SqlBinding } from '../../src/store/db'
import { ensureSchema } from '../../src/store/schema'
import { dumpTables, withStore } from './harness'
import { canonGo, canonTs, maskGoldenWallClock, maskTsWallClock, reviveArg, type TableDump } from './normalize'

/** The reserved scenario step that runs raw SQL on both sides, to plant rows no ported method writes. Never a method name. */
const EXEC = '$exec'

type Call = { method: GoMethod | typeof EXEC; args: unknown[] }
type Golden = {
	generatedAt: number
	results: { method: string; returns: unknown[]; error?: string }[]
	tables: TableDump
}

const scenarios = import.meta.glob<Call[]>('../fixtures/store/*.scenario.json', { eager: true, import: 'default' })
const goldens = import.meta.glob<Golden>('../fixtures/store/*.golden.json', { eager: true, import: 'default' })

const goldenFor = (scenarioPath: string): Golden | undefined => goldens[scenarioPath.replace('.scenario.json', '.golden.json')]
const nameOf = (path: string): string => path.replace(/^.*\//, '').replace('.scenario.json', '')

type Outcome = { returns: unknown[]; error?: string }

function invoke(fn: StoreFn, db: Parameters<StoreFn>[0], args: unknown[]): Outcome {
	try {
		const out = fn(db, ...(args.map((a) => reviveArg(a)) as never[]))
		return { returns: out === undefined ? [] : [canonTs(out)] }
	} catch (e) {
		return { returns: [], error: e instanceof Error ? e.message : String(e) }
	}
}

/** `$exec` args are `[sql, [bindings...]]`, passed through untouched: a binding that looks like a timestamp stays text. */
function exec(db: Parameters<StoreFn>[0], args: unknown[]): Outcome {
	const [sql, bindings, ...extra] = args
	if (typeof sql !== 'string' || !Array.isArray(bindings) || extra.length > 0) throw new Error(`${EXEC} wants [sql, [bindings...]]`)
	try {
		db.run(sql, ...(bindings as SqlBinding[]))
		return { returns: [] }
	} catch (e) {
		return { returns: [], error: e instanceof Error ? e.message : String(e) }
	}
}

const called = new Set<string>()

describe('store scenarios against the Go oracle', () => {
	for (const [path, calls] of Object.entries(scenarios)) {
		it(nameOf(path), async () => { // oxlint-disable-line vitest/valid-title -- the title is a string derived from the scenario path
			const golden = goldenFor(path)
			if (golden === undefined) throw new Error(`no golden for ${path}; run npm run fixtures`)
			const { outcomes, tables } = await withStore((db, storage) => {
				ensureSchema(db)
				const results = calls.map((call) => {
					if (call.method === EXEC) return exec(db, call.args)
					called.add(call.method)
					const fn = METHODS[call.method]
					if (fn === 'todo') throw new Error(`${call.method} is not ported`)
					return invoke(fn, db, call.args)
				})
				return { outcomes: results, tables: dumpTables(storage) }
			})
			expect(outcomes).toHaveLength(golden.results.length)
			calls.forEach((call, i) => {
				const want = golden.results[i]
				const got = outcomes[i]
				const label = `#${i} ${call.method}`
				expect({ label, error: got?.error ?? null }).toEqual({ label, error: want?.error ?? null })
				const compareReturns = want?.error === undefined
				expect({ label, returns: compareReturns ? got?.returns : undefined }).toEqual({ label, returns: compareReturns ? want?.returns.map(canonGo) : undefined })
			})
			expect(maskTsWallClock(tables)).toEqual(maskGoldenWallClock(golden.tables, golden.generatedAt))
		})
	}

	it('exercises every ported method in at least one scenario', () => {
		const ported = Object.entries(METHODS).filter(([, fn]) => fn !== 'todo').map(([name]) => name)
		expect(ported.filter((name) => !called.has(name))).toEqual([])
	})
})
