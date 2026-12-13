// Regenerates every store golden from wacli's real Go code. Run through `npm run fixtures`.
// Needs git and go. The goldens are checked in, so tests never need Go.
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { maskGoldenWallClock } from '../../test/store/normalize.ts' // the same masking the tests use

const ROOT = resolve(import.meta.dirname, '../..')
const PIN = '78c5713a5283f366122e1a1aa810e72eb99b05b2'
const REMOTE = 'https://github.com/openclaw/wacli.git'
const CLONE = join(ROOT, '.cache/wacli')
const BIN = join(ROOT, '.cache/fixturegen')
const FIXTURES = join(ROOT, 'test/fixtures/store')
const FIXED_NOW = '1767225600' // 2026-01-01T00:00:00Z
const env = { ...process.env, GOFLAGS: '-mod=mod', WACLI_FIXTURE_NOW: FIXED_NOW }

const run = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'inherit'], env, maxBuffer: 1 << 28 }).toString()
const git = (...args) => run('git', ['-C', CLONE, ...args])

function ensureClone() {
	mkdirSync(join(ROOT, '.cache'), { recursive: true })
	if (!existsSync(join(CLONE, '.git'))) {
		run('git', ['init', '-q', CLONE])
		git('remote', 'add', 'origin', REMOTE)
	}
	let head = ''
	try {
		head = git('rev-parse', 'HEAD').trim()
	} catch {
		// fresh repository with no commits
	}
	if (head !== PIN) {
		git('fetch', '--depth', '1', 'origin', PIN)
		git('checkout', '-q', '--force', PIN)
	}
	git('checkout', '-q', '--', '.') // drop patches from an earlier run
	rmSync(join(CLONE, 'cmd/fixturegen'), { recursive: true, force: true })
}

const CLOCK_GO = `package store

import (
	"os"
	"strconv"
	"time"
)

var nowUTC = func() time.Time {
	if s := os.Getenv("WACLI_FIXTURE_NOW"); s != "" {
		if sec, err := strconv.ParseInt(s, 10, 64); err == nil {
			return time.Unix(sec, 0).UTC()
		}
	}
	return time.Now().UTC()
}
`

function patch() {
	writeFileSync(join(CLONE, 'internal/store/clock.go'), CLOCK_GO)
	for (const file of ['arrivals.go', 'changes.go']) { // retention floors read the wall clock directly
		const path = join(CLONE, 'internal/store', file)
		const before = readFileSync(path, 'utf8')
		const after = before.replaceAll('time.Now().Unix()-changeRetentionSeconds', 'nowUTC().Add(0*time.Second).Unix()-changeRetentionSeconds') // keeps the time import used
		if (before === after) throw new Error(`clock patch did not apply to ${file}`)
		writeFileSync(path, after)
	}
	mkdirSync(join(CLONE, 'cmd/fixturegen'), { recursive: true })
	copyFileSync(join(import.meta.dirname, 'fixturegen.go'), join(CLONE, 'cmd/fixturegen/main.go'))
}

const build = () => run('go', ['-C', CLONE, 'build', '-tags', 'sqlite_fts5', '-o', BIN, './cmd/fixturegen'])

function withTempDb(fn) {
	const dir = mkdtempSync(join(tmpdir(), 'wacli-fixtures-'))
	try {
		return fn(join(dir, 'wacli.db'))
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

// generatedAt is the wall time of the oracle run; SQLite stamps strftime('%s','now') columns with it (see test/store/normalize.ts).
// An unchanged golden keeps its old stamp, so a second run leaves no diff.
function writeScenarioGolden(path, golden) {
	const render = (stamp) => `${JSON.stringify({ generatedAt: stamp, ...golden }, null, ' ')}\n`
	if (existsSync(path)) {
		const old = JSON.parse(readFileSync(path, 'utf8'))
		const stamp = Math.floor(Date.now() / 1000)
		const same = (a, at) => JSON.stringify({ results: a.results, tables: maskGoldenWallClock(a.tables, at) })
		if (typeof old.generatedAt === 'number' && same(old, old.generatedAt) === same(golden, stamp)) return
	}
	writeFileSync(path, render(Math.floor(Date.now() / 1000)))
}

function generate(prefix = '') {
	mkdirSync(FIXTURES, { recursive: true })
	if (prefix === '') {
		writeFileSync(join(FIXTURES, 'methods.golden.txt'), run(BIN, ['--list-methods']))
		writeFileSync(join(FIXTURES, 'schema.golden.json'), withTempDb((db) => run(BIN, ['--schema', db])))
	}
	const scenarios = readdirSync(FIXTURES).filter((f) => f.endsWith('.scenario.json') && f.startsWith(prefix)).sort()
	for (const file of scenarios) {
		const golden = JSON.parse(withTempDb((db) => run(BIN, [join(FIXTURES, file), db])))
		writeScenarioGolden(join(FIXTURES, file.replace('.scenario.json', '.golden.json')), golden)
	}
	console.log(`fixtures: methods, schema, ${scenarios.length} scenario goldens`)
}

const only = process.argv.slice(2).find((a) => !a.startsWith('-')) // `npm run fixtures -- <prefix>` regenerates matching scenario goldens with the built oracle
if (only !== undefined) {
	if (!existsSync(BIN)) throw new Error('run npm run fixtures once without a prefix to build the oracle')
	generate(only)
	process.exit(0)
}
ensureClone()
patch()
build()
generate()
run('node', [join(import.meta.dirname, 'gen-schema.mjs')]) // schema.golden.json -> src/store/schema.generated.ts
run('node', [join(import.meta.dirname, 'gen-sqlc.mjs')]) // wacli's sqlc queries -> src/store/sqlc.generated.ts
