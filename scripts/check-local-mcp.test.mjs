import assert from 'node:assert/strict'
import { test } from 'node:test'
import { describeRun, EXPECTED_TOOLS } from './check-local-mcp.mjs'

const seen = { tools: EXPECTED_TOOLS, status: 'ok', whatsapp: 'not_linked', refused: 'params', unknown: 'is refused' }

test('reports a run with the expected tools as such, and one without them as not', () => {
  assert.match(describeRun('c', seen)[0], /listed 11 tools \(the expected ones, in order\)/)
  assert.match(describeRun('c', { ...seen, tools: EXPECTED_TOOLS.slice(1) })[0], /NOT the expected ones/)
})

test('names the steps and holds nothing but a status, a name or a count', () => {
  assert.deepEqual(describeRun('c', seen).slice(1), ['c: account_status ok, whatsapp not_linked', 'c: an argument the tool does not take refused as params', 'c: a tool that is not listed is refused'])
})

test('lists no tool for pairing, cancelling or logging out', () => {
  for (const name of EXPECTED_TOOLS) assert.doesNotMatch(name, /start|cancel|logout/)
})
