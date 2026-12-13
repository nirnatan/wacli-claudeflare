import { describe, expect, it } from 'vitest'
import { METHODS } from '../../src/store/methods'
import type { GoMethod, StoreFn } from '../../src/store/methods'
import { Returns } from '../../src/store/returns'
import { ensureSchema } from '../../src/store/schema'
import { dumpTables, withStore } from './harness'
import { canonGo, canonTs, maskGoldenWallClock, maskTsWallClock, reviveArg } from './normalize'

type Call = { method: GoMethod; args: unknown[] }
type Golden = {
	generatedAt: number
	results: { method: string; returns: unknown[]; error?: string }[]
	tables: Record<string, Record<string, unknown>[]>
}

const scenarios = import.meta.glob<Call[]>('../fixtures/store/*.scenario.json', { eager: true, import: 'default' })
const goldens = import.meta.glob<Golden>('../fixtures/store/*.golden.json', { eager: true, import: 'default' })

const goldenFor = (scenarioPath: string): Golden | undefined => goldens[scenarioPath.replace('.scenario.json', '.golden.json')]
const nameOf = (path: string): string => path.replace(/^.*\//, '').replace('.scenario.json', '')

type Outcome = { returns: unknown[]; error?: string }

function invoke(fn: StoreFn, db: Parameters<StoreFn>[0], args: unknown[]): Outcome {
	try {
		const out = fn(db, ...(args.map((a) => reviveArg(a)) as never[]))
		if (out instanceof Returns) return { returns: out.values.map(canonTs) }
		return { returns: out === undefined ? [] : [canonTs(out)] }
	} catch (e) {
		return { returns: [], error: e instanceof Error ? e.message : String(e) }
	}
}

const called = new Set<string>()

describe('store scenarios against the Go oracle', () => {
	for (const [path, calls] of Object.entries(scenarios)) {
		it(nameOf(path), async () => {
			const golden = goldenFor(path)
			if (golden === undefined) throw new Error(`no golden for ${path}; run npm run fixtures`)
			const { outcomes, tables } = await withStore((db, storage) => {
				ensureSchema(db)
				const outcomes = calls.map((call) => {
					called.add(call.method)
					const fn = METHODS[call.method]
					if (fn === 'todo') throw new Error(`${call.method} is not ported`)
					return invoke(fn, db, call.args)
				})
				return { outcomes, tables: dumpTables(storage) }
			})
			expect(outcomes).toHaveLength(golden.results.length)
			calls.forEach((call, i) => {
				const want = golden.results[i]
				const got = outcomes[i]
				const label = `#${i} ${call.method}`
				expect({ label, error: got?.error ?? null }).toEqual({ label, error: want?.error ?? null })
				if (want?.error === undefined) expect({ label, returns: got?.returns }).toEqual({ label, returns: want?.returns.map(canonGo) })
			})
			expect(maskTsWallClock(tables)).toEqual(maskGoldenWallClock(golden.tables, golden.generatedAt))
		})
	}

	it('exercises every ported method in at least one scenario', () => {
		const ported = Object.entries(METHODS).filter(([, fn]) => fn !== 'todo').map(([name]) => name)
		expect(ported.filter((name) => !called.has(name))).toEqual([])
	})
})
