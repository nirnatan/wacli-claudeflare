import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { writeScenarioGolden } from './golden.mjs'

const golden = (overrides = {}) => ({
  results: [{ method: 'CountChats', returns: [1] }],
  tables: { chats: [{ jid: 'a', archived: 0 }], message_changes: [{ id: 1, recorded_at: 1000 }] },
  ...overrides,
})
const path = () => join(mkdtempSync(join(tmpdir(), 'golden-')), 'x.golden.json')
const written = (file) => JSON.parse(readFileSync(file, 'utf8'))

test('writes a new golden with the stamp first, one space of indent and a final newline', () => {
  const file = path()
  writeScenarioGolden(file, golden(), 1000)
  assert.equal(readFileSync(file, 'utf8'), `${JSON.stringify({ generatedAt: 1000, ...golden() }, null, ' ')}\n`)
})

test('an unchanged golden keeps its stamp', () => {
  const file = path()
  writeScenarioGolden(file, golden(), 1000)
  const before = readFileSync(file, 'utf8')
  writeScenarioGolden(file, golden(), 2000)
  assert.equal(readFileSync(file, 'utf8'), before)
})

test('a wall-clock column that moved with the run does not count as a change', () => {
  const file = path()
  writeScenarioGolden(file, golden(), 1000)
  const later = golden({ tables: { chats: [{ jid: 'a', archived: 0 }], message_changes: [{ id: 1, recorded_at: 1500 }] } })
  writeScenarioGolden(file, later, 1500)
  assert.equal(written(file).generatedAt, 1000)
})

test('a changed result is rewritten with the new stamp', () => {
  const file = path()
  writeScenarioGolden(file, golden(), 1000)
  writeScenarioGolden(file, golden({ results: [{ method: 'CountChats', returns: [2] }] }), 2000)
  assert.deepEqual(written(file), { generatedAt: 2000, ...golden({ results: [{ method: 'CountChats', returns: [2] }] }) })
})

test('a changed ordinary column is rewritten with the new stamp', () => {
  const file = path()
  writeScenarioGolden(file, golden(), 1000)
  const changed = golden({ tables: { chats: [{ jid: 'a', archived: 1 }], message_changes: [{ id: 1, recorded_at: 1000 }] } })
  writeScenarioGolden(file, changed, 2000)
  assert.equal(written(file).generatedAt, 2000)
  assert.equal(written(file).tables.chats[0].archived, 1)
})

test('a wall-clock column far from the run is a real change', () => {
  const file = path()
  writeScenarioGolden(file, golden(), 1000)
  const far = golden({ tables: { chats: [{ jid: 'a', archived: 0 }], message_changes: [{ id: 1, recorded_at: 500_000 }] } })
  writeScenarioGolden(file, far, 2000)
  assert.equal(written(file).generatedAt, 2000)
})

test('a golden with no numeric stamp is rewritten', () => {
  const file = path()
  writeFileSync(file, `${JSON.stringify(golden())}\n`)
  writeScenarioGolden(file, golden(), 3000)
  assert.equal(written(file).generatedAt, 3000)
})
