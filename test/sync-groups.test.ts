import { WAMessageAddressingMode } from 'baileys'
import type { GroupMetadata } from 'baileys'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Sql } from '../src/db/sql'
import { ensureChat, findChat } from '../src/store/chats'
import { GROUP_FETCH_EVERY_MS, GROUP_FETCH_RETRY_MS, GroupFetchStore } from '../src/wa/group-fetch'
import { SYNC_TIMING } from '../src/wa/sync-run'
import { ANN, BOB, GROUP } from './fixtures/events'
import { captureLogs, flush } from './helpers'
import { inAccount, openQueue, settle, startRun } from './sync-helpers'
import type { Harness } from './sync-helpers'

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
})

const OTHER = '120363000000000002@g.us'

const metadata = (id: string, subject: string, over: Partial<GroupMetadata> = {}): GroupMetadata => ({
	id,
	subject,
	desc: `about ${subject}`,
	owner: ANN,
	addressingMode: WAMessageAddressingMode.LID,
	participants: [{ id: ANN, admin: 'superadmin' }, { id: '97531246809753@lid', phoneNumber: BOB }],
	...over,
})

const groupRow = (sql: Sql, jid: string) => findChat(sql, [jid])?.row

/** The chats the owner's account held when the group names were missing: groups with a message and no name. */
const seedUnnamed = (sql: Sql) => {
	ensureChat(sql, [GROUP], 1)
	ensureChat(sql, [OTHER], 1)
}

/** Runs one sync to its end. `during` plays WhatsApp after the queue was sent. */
async function sync(h: Harness, during: () => Promise<void> = async () => {}) {
	const { run } = await startRun(h)
	await openQueue(h)
	h.wa.last.queueSent()
	await flush()
	await during()
	await settle(SYNC_TIMING.quietMs + 1_000)
	return { run } // awaiting the promise itself would wait for the whole run
}

const rowsOf = async (h: Harness, body: () => Promise<unknown>) => {
	const before = h.account.sync.status().budget.rows
	await body()
	return h.account.sync.status().budget.rows - before
}

describe('the group query of a run', () => {
	it('asks once the queue was sent, holds the run open until WhatsApp answers, and stores the names and the members', () =>
		inAccount(
			'groups-ask',
			async (h) => {
				const lines = captureLogs()
				seedUnnamed(h.sql)
				const { run } = await startRun(h)
				await openQueue(h)
				expect(h.wa.last.calls).not.toContain('groups') // not before the queue: what it held about a group is stored first
				h.wa.last.queueSent()
				await flush()
				expect(h.wa.last.calls.filter((call) => call === 'groups')).toHaveLength(1)
				let done = false
				void run.then(() => (done = true))
				await settle(SYNC_TIMING.quietMs + 3_000) // far past the quiet time: nothing but the query keeps the run open
				expect(done).toBe(false)
				h.wa.last.answerGroups([metadata(GROUP, 'Trip planning'), metadata(OTHER, 'Book club')])
				await settle(SYNC_TIMING.quietMs + 100)
				const report = await run
				expect(report).toMatchObject({ ok: true, result: { outcome: 'ok', ended: 'drained', groupFetch: { why: 'first', result: 'ok', count: 2, ms: expect.any(Number) } } })
				expect(groupRow(h.sql, GROUP)).toMatchObject({ name: 'Trip planning', groupMeta: { subject: 'Trip planning', description: 'about Trip planning', participants: [{ jid: ANN, admin: 'superadmin' }, { jid: '97531246809753@lid', altJid: BOB, admin: null }] } })
				expect(groupRow(h.sql, OTHER)?.name).toBe('Book club')
				expect(new GroupFetchStore(h.sql).lastAt()).toBeGreaterThan(0)
				expect(lines.find((l) => l.kind === 'sync')).toMatchObject({ run: 'ok', ended: 'drained', groupFetch: { why: 'first', result: 'ok', count: 2 }, counters: { failures: 0 } })
				expect(JSON.stringify(lines)).not.toMatch(/Trip planning|Book club/) // the line counts groups and names none
				expect(vi.getTimerCount()).toBe(0)
			},
			{ groupsAskedAt: null },
		))

	it('stores an answer that arrives while Baileys buffers, as the run looks at it, and not only at the next tick', () =>
		inAccount(
			'groups-buffered',
			async (h) => {
				seedUnnamed(h.sql)
				const { run } = await startRun(h)
				await openQueue(h)
				h.wa.last.queueSent()
				await flush()
				h.wa.last.ev.buffer() // Baileys is buffering when the answer arrives, as it is while a buffered function runs
				h.wa.last.answerGroups([metadata(GROUP, 'Trip planning')])
				await flush()
				expect(h.wa.last.ev.isBuffering()).toBe(false) // the run's look at the answer wrote what Baileys held
				expect(groupRow(h.sql, GROUP)?.name).toBe('Trip planning')
				await settle(SYNC_TIMING.quietMs + 100)
				expect(await run).toMatchObject({ ok: true, result: { groupFetch: { result: 'ok' } } })
			},
			{ groupsAskedAt: null },
		))

	it('loses the answer for a group that a notification updated in the same buffered window, because Baileys keeps the first update of a group (`Utils/event-buffer.js` about 495); the next day\'s query repairs it', () =>
		inAccount(
			'groups-first-wins',
			async (h) => {
				seedUnnamed(h.sql)
				const { run } = await startRun(h)
				await openQueue(h)
				h.wa.last.queueSent()
				await flush()
				h.wa.last.ev.buffer()
				h.wa.last.deliver('groups.update', [{ id: GROUP, subject: 'Renamed' }])
				h.wa.last.answerGroups([metadata(GROUP, 'Trip planning')])
				await settle(SYNC_TIMING.pollMs + SYNC_TIMING.quietMs + 100)
				await run
				expect(groupRow(h.sql, GROUP)).toMatchObject({ name: 'Renamed', groupMeta: null }) // when Baileys keeps the later update too, this test fails and the limit in AGENTS.md goes
			},
			{ groupsAskedAt: null },
		))

	it('does not ask when the last answer is recent and every group has a name and its details', () =>
		inAccount('groups-recent', async (h) => {
			const { run } = await sync(h)
			expect(await run).toMatchObject({ ok: true, result: { ended: 'drained' } })
			expect(h.wa.last.calls).not.toContain('groups')
			expect(await run).not.toHaveProperty('result.groupFetch')
		}))

	it.each([
		['an answer a day old', GROUP_FETCH_EVERY_MS, false, 'stale'],
		['an unnamed group when the last answer is over six hours old', GROUP_FETCH_RETRY_MS, true, 'unnamed'],
	] as const)('asks for %s', (_name, age, unnamed, why) =>
		inAccount(
			`groups-why-${why}`,
			async (h) => {
				if (unnamed) seedUnnamed(h.sql)
				const { run } = await sync(h, async () => h.wa.last.answerGroups([]))
				expect(await run).toMatchObject({ ok: true, result: { groupFetch: { why, result: 'ok', count: 0 } } })
			},
			{ groupsAskedAt: Date.now() - age - 1_000 },
		))

	it('does not ask for an unnamed group within six hours of the last answer, so a group the account has left costs no query on every run', () =>
		inAccount(
			'groups-retry',
			async (h) => {
				seedUnnamed(h.sql)
				await sync(h)
				expect(h.wa.last.calls).not.toContain('groups')
			},
			{ groupsAskedAt: Date.now() - GROUP_FETCH_RETRY_MS + 60_000 },
		))

	it('does not ask a run the flag never reaches, and asks again at the next that gets it', () =>
		inAccount(
			'groups-noflag',
			async (h) => {
				const { run } = await startRun(h)
				await openQueue(h)
				await settle(SYNC_TIMING.quietWithoutFlagMs + 100)
				expect(await run).toMatchObject({ ok: true, result: { ended: 'quiet' } })
				expect(h.wa.last.calls).not.toContain('groups')
				const { run: second } = await sync(h)
				expect(h.wa.last.calls).toContain('groups') // still due: nothing recorded it
				h.wa.last.answerGroups([])
				await settle(SYNC_TIMING.quietMs + 100)
				expect(await second).toMatchObject({ ok: true })
			},
			{ groupsAskedAt: null },
		))

	it('goes on without the answer after the bound, and ends ok with nothing recorded', () =>
		inAccount(
			'groups-timeout',
			async (h) => {
				const lines = captureLogs()
				const { run } = await sync(h)
				await settle(SYNC_TIMING.groupQueryMs)
				const report = await run
				expect(report).toMatchObject({ ok: true, result: { outcome: 'ok', ended: 'drained', groupFetch: { why: 'first', result: 'timeout', ms: SYNC_TIMING.groupQueryMs } } })
				expect(report).not.toHaveProperty('result.groupFetch.count')
				expect(new GroupFetchStore(h.sql).lastAt()).toBeNull()
				expect(lines.find((l) => l.kind === 'sync')).toMatchObject({ run: 'ok', outcome: 'ok', groupFetch: { result: 'timeout' } })
				expect(lines.methods.at(-1)).toBe('log') // a slow answer is not an error level line
				expect(h.wa.last.calls.filter((call) => call === 'groups')).toHaveLength(1)
				expect(vi.getTimerCount()).toBe(0)
			},
			{ groupsAskedAt: null },
		))

	it('counts a refused query and goes on', () =>
		inAccount(
			'groups-refused',
			async (h) => {
				const lines = captureLogs()
				const { run } = await sync(h, async () => {
					h.wa.last.refuseGroups('forbidden')
					await flush()
				})
				expect(await run).toMatchObject({ ok: true, result: { outcome: 'ok', groupFetch: { why: 'first', result: 'failed', ms: expect.any(Number) } } })
				expect(new GroupFetchStore(h.sql).lastAt()).toBeNull()
				expect(JSON.stringify(lines)).not.toContain('forbidden') // the closed fields carry no text
			},
			{ groupsAskedAt: null },
		))

	it('reports a query the deadline cut, and an answer that comes after the run writes nothing', () =>
		inAccount(
			'groups-cut',
			async (h) => {
				h.account.sync.timing = { ...SYNC_TIMING, groupQueryMs: 10 * SYNC_TIMING.deadlineMs }
				const { run } = await startRun(h)
				await openQueue(h)
				h.wa.last.queueSent()
				await flush()
				const [late] = h.wa.last.groupQueries.splice(0) // so the end of the socket does not reject it: an answer that still gets through
				await settle(SYNC_TIMING.deadlineMs + 100)
				expect(await run).toMatchObject({ ok: true, result: { outcome: 'partial', ended: 'deadline', groupFetch: { why: 'first', result: 'cut', ms: expect.any(Number) } } })
				late?.resolve({ [GROUP]: metadata(GROUP, 'Too late') })
				await settle(10_000)
				expect(new GroupFetchStore(h.sql).lastAt()).toBeNull()
				expect(vi.getTimerCount()).toBe(0)
			},
			{ groupsAskedAt: null },
		))

	it('is cut by a close from WhatsApp too, with nothing recorded, so the next run asks again', () =>
		inAccount(
			'groups-closed',
			async (h) => {
				const { run } = await startRun(h)
				await openQueue(h)
				h.wa.last.queueSent()
				await flush()
				h.wa.last.close(500)
				await flush()
				expect(await run).toMatchObject({ ok: false })
				expect(new GroupFetchStore(h.sql).lastAt()).toBeNull()
				const { run: next } = await sync(h)
				expect(h.wa.sockets).toHaveLength(2)
				expect(h.wa.last.calls).toContain('groups')
				h.wa.last.answerGroups([])
				await settle(SYNC_TIMING.quietMs + 100)
				expect(await next).toMatchObject({ ok: true })
			},
			{ groupsAskedAt: null },
		))

	it('is one query for a caller that joins the run', () =>
		inAccount(
			'groups-join',
			async (h) => {
				const { run } = await startRun(h)
				const joined = h.account.sync.run('command')
				await openQueue(h)
				h.wa.last.queueSent()
				await flush()
				h.wa.last.answerGroups([metadata(GROUP, 'Trip planning')])
				await settle(SYNC_TIMING.quietMs + 100)
				expect(await run).toMatchObject({ ok: true, result: { joined: false, groupFetch: { result: 'ok' } } })
				expect(await joined).toMatchObject({ ok: true, result: { joined: true, groupFetch: { result: 'ok' } } })
				expect(h.wa.sockets).toHaveLength(1)
				expect(h.wa.last.calls.filter((call) => call === 'groups')).toHaveLength(1)
			},
			{ groupsAskedAt: null },
		))
})

describe('what the group query costs in rows (PLAN.md, "Free tier budget")', () => {
	it('is nothing for a run that does not ask, the stamp and the changed chats for one that stores, and the stamp alone for one that changes nothing', () =>
		inAccount('groups-rows', async (h) => {
			seedUnnamed(h.sql)
			const groups = [metadata(GROUP, 'Trip planning'), metadata(OTHER, 'Book club')]
			const stamp = new GroupFetchStore(h.sql)
			const cost = async (ageMs: number, during?: () => Promise<void>) => {
				stamp.record(Date.now() - ageMs) // through the harness's own counter, so only the run's rows are counted below
				return rowsOf(h, async () => {
					await (await sync(h, during)).run
				})
			}
			const answer = async () => {
				h.wa.last.answerGroups(groups)
				await flush()
			}
			const quiet = await cost(60_000)
			const stored = await cost(GROUP_FETCH_EVERY_MS + 1_000, answer)
			const unchanged = await cost(GROUP_FETCH_EVERY_MS + 1_000, answer)
			expect(quiet).toBe(4) // sync_state at the start and the end, and the alarm: the fixed cost of a run
			expect(stored - quiet).toBe(1 + 2) // the stamp, and one chat row for each group (its name and its members in one update)
			expect(unchanged - quiet).toBe(1) // the stamp alone: ingest of the same groups again writes no row
		}))
})
