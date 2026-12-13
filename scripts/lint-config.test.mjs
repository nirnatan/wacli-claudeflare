import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

const ROOT = resolve(import.meta.dirname, '..')
const OXLINT = join(ROOT, 'node_modules/.bin/oxlint')
const PLAIN = 'export function probe() {\n\tPromise.resolve(1)\n}\n'
const NODE_API = "import { readFile } from 'node:fs/promises'\nexport function probe() {\n\treadFile('x')\n}\n" // only a promise to the linter when a tsconfig with Node types covers the file

// Type-aware rules silently stop for a folder that no tsconfig covers, so each linted area gets a planted violation.
const AREAS = {
	'src/lint-probe.ts': PLAIN,
	'test/lint-probe.ts': PLAIN,
	'test/store/lint-probe.ts': PLAIN,
	'scripts/lint-probe.mjs': NODE_API,
	'scripts/lint-probe.test.mjs': NODE_API,
	'tools/fixtures/lint-probe.mjs': NODE_API,
}

for (const [file, source] of Object.entries(AREAS)) {
	test(`an unawaited promise in ${file} fails the linter`, () => {
		const path = join(ROOT, file)
		writeFileSync(path, source)
		try {
			const run = spawnSync(OXLINT, [file], { cwd: ROOT, encoding: 'utf8' })
			assert.equal(run.status, 1, run.stdout + run.stderr)
			assert.match(run.stdout, /no-floating-promises/)
		} finally {
			rmSync(path)
		}
	})
}

test('a console call in src/ outside src/log.ts fails the linter', () => {
	const file = 'src/lint-probe.ts'
	writeFileSync(join(ROOT, file), "export function probe() {\n\tconsole.log('x')\n}\n")
	try {
		const run = spawnSync(OXLINT, [file], { cwd: ROOT, encoding: 'utf8' })
		assert.equal(run.status, 1, run.stdout + run.stderr)
		assert.match(run.stdout, /no-console/)
	} finally {
		rmSync(join(ROOT, file))
	}
})

test('the checked-in code passes the linter', () => {
	const run = spawnSync(OXLINT, ['--report-unused-disable-directives', '--deny-warnings'], { cwd: ROOT, encoding: 'utf8' })
	assert.equal(run.status, 0, run.stdout + run.stderr)
})
