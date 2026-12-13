// Kept apart from run.mjs so a test can import it without running the generator.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

import { maskGoldenWallClock } from '../../test/store/normalize.ts' // the same masking the tests use

// generatedAt is the wall time of the oracle run; SQLite stamps strftime('%s','now') columns with it (see test/store/normalize.ts).
// An unchanged golden keeps its old stamp, so a second run leaves no diff.
export function writeScenarioGolden(path, golden, stamp = Math.floor(Date.now() / 1000)) {
	if (existsSync(path)) {
		const old = JSON.parse(readFileSync(path, 'utf8'))
		const same = (a, at) => JSON.stringify({ results: a.results, tables: maskGoldenWallClock(a.tables, at) })
		if (typeof old.generatedAt === 'number' && same(old, old.generatedAt) === same(golden, stamp)) return
	}
	writeFileSync(path, `${JSON.stringify({ generatedAt: stamp, ...golden }, null, ' ')}\n`)
}
