import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

const ROOT = resolve(import.meta.dirname, '..')
const OXLINT = join(ROOT, 'node_modules/.bin/oxlint')
const FLOATING = 'export function probe() {\n\tPromise.resolve(1)\n}\n'

// Type-aware rules silently stop for a folder that no tsconfig covers, so each linted area gets a planted violation.
const AREAS = ['src/lint-probe.ts', 'test/lint-probe.ts', 'test/store/lint-probe.ts', 'scripts/lint-probe.mjs', 'scripts/lint-probe.test.mjs', 'tools/fixtures/lint-probe.mjs']

for (const file of AREAS) {
	test(`an unawaited promise in ${file} fails the linter`, () => {
		const path = join(ROOT, file)
		writeFileSync(path, FLOATING)
		try {
			const run = spawnSync(OXLINT, [file], { cwd: ROOT, encoding: 'utf8' })
			assert.equal(run.status, 1, run.stdout + run.stderr)
			assert.match(run.stdout, /no-floating-promises/)
		} finally {
			rmSync(path)
		}
	})
}

test('the checked-in code passes the linter', () => {
	const run = spawnSync(OXLINT, ['--report-unused-disable-directives', '--deny-warnings'], { cwd: ROOT, encoding: 'utf8' })
	assert.equal(run.status, 0, run.stdout + run.stderr)
})
