import { WAMessageAddressingMode } from 'baileys'
import type { GroupMetadata } from 'baileys'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Sql } from '../src/db/sql'
import { ensureChat, findChat } from '../src/store/chats'
import { GROUP_QUERY, GroupFetchStore } from '../src/wa/group-fetch'
import { SYNC_TIMING } from '../src/wa/sync-run'
import { ANN, BOB, GROUP } from './fixtures/events'
import { fail } from './fake-whatsapp'
import { captureLogs, flush } from './helpers'
import { inAccount, openQueue, pastCooldown, settle, startRun } from './sync-helpers'
import type { Harness } from './sync-helpers'
import { ALL_SCOPES } from '../src/scopes'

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

/** An account whose last attempt was `ageMs` ago and ended so; the seed runs before the object starts. */
const lastAttempt = (ageMs: number, attempt: Parameters<GroupFetchStore['record']>[1], unnamed = false) => ({
	groupsAskedAt: null,
	seed: (sql: Sql) => {
		if (unnamed) seedUnnamed(sql)
		new GroupFetchStore(sql).record(Date.now() - ageMs, attempt)
	},
})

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

const lastOf = (h: Harness) => new GroupFetchStore(h.sql).last()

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
				await settle(SYNC_TIMING.quietMs + 3_000) // past the quiet time: nothing but the query keeps the run open
				expect(done).toBe(false)
				h.wa.last.answerGroups([metadata(GROUP, 'Trip planning'), metadata(OTHER, 'Book club')])
				await settle(SYNC_TIMING.quietMs + 100)
				const report = await run
				expect(report).toMatchObject({ ok: true, result: { outcome: 'ok', ended: 'drained', groupFetch: { why: 'first', result: 'ok', count: 2, ms: expect.any(Number) } } })
				expect(groupRow(h.sql, GROUP)).toMatchObject({ name: 'Trip planning', groupMeta: { subject: 'Trip planning', description: 'about Trip planning', participants: [{ jid: ANN, admin: 'superadmin' }, { jid: '97531246809753@lid', altJid: BOB, admin: null }] } })
				expect(groupRow(h.sql, OTHER)?.name).toBe('Book club')
				expect(lastOf(h)).toEqual({ askedAt: expect.any(Number), retry: null }) // every group is complete: the next ask is a day away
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

	it('loses the answer for a group that a notification updated in the same buffered window, because Baileys keeps the first update of a group (`Utils/event-buffer.js` about 495); the ask six hours later repairs it', () =>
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
				expect(lastOf(h)?.retry).toBe('incomplete')
			},
			{ groupsAskedAt: null },
		))

	it('does not ask when the last answer is recent and left every group complete', () =>
		inAccount('groups-recent', async (h) => {
			const { run } = await sync(h)
			expect(await run).toMatchObject({ ok: true, result: { ended: 'drained' } })
			expect(h.wa.last.calls).not.toContain('groups')
			expect(await run).not.toHaveProperty('result.groupFetch')
		}))

	it.each([
		['after an answer a day old', GROUP_QUERY.everyMs, { why: 'first', result: 'ok' }, false, 'stale'],
		['six hours after an attempt that got no answer', GROUP_QUERY.retryMs, { why: 'stale', result: 'cut' }, false, 'unanswered'],
		['six hours after an answer that left a group incomplete', GROUP_QUERY.retryMs, { why: 'stale', result: 'ok' }, true, 'incomplete'],
	] as const)('asks %s', (_name, age, attempt, unnamed, why) =>
		inAccount(
			`groups-why-${why}`,
			async (h) => {
				const { run } = await sync(h, async () => h.wa.last.answerGroups([]))
				expect(await run).toMatchObject({ ok: true, result: { groupFetch: { why, result: 'ok', count: 0 } } })
			},
			lastAttempt(age + 1_000, attempt, unnamed),
		))

	it.each([
		['an attempt that got no answer', { why: 'stale', result: 'failed' }, false],
		['an answer that left a group incomplete', { why: 'stale', result: 'ok' }, true],
	] as const)('does not ask within six hours of %s, so neither a slow WhatsApp nor a group the account has left costs a query on every run', (_name, attempt, unnamed) =>
		inAccount(
			`groups-wait-${attempt.result}`,
			async (h) => {
				await (await sync(h)).run
				expect(h.wa.last.calls).not.toContain('groups')
			},
			lastAttempt(GROUP_QUERY.retryMs - 60_000, attempt, unnamed),
		))

	it('does not ask a run the flag never reaches, and asks at the next that gets it', () =>
		inAccount(
			'groups-noflag',
			async (h) => {
				const { run } = await startRun(h)
				await openQueue(h)
				await settle(SYNC_TIMING.quietWithoutFlagMs + 100)
				expect(await run).toMatchObject({ ok: true, result: { ended: 'quiet' } })
				expect(h.wa.last.calls).not.toContain('groups')
				expect(lastOf(h)).toBeNull() // no attempt
				await pastCooldown()
				const { run: second } = await sync(h)
				expect(h.wa.last.calls).toContain('groups')
				h.wa.last.answerGroups([])
				await settle(SYNC_TIMING.quietMs + 100)
				expect(await second).toMatchObject({ ok: true })
			},
			{ groupsAskedAt: null },
		))

	it('stops holding the run after its bound, ends ok, records the attempt, and leaves no timer: an answer after the run reaches nothing', () =>
		inAccount(
			'groups-hold',
			async (h) => {
				const lines = captureLogs()
				seedUnnamed(h.sql)
				const { run } = await sync(h)
				await settle(GROUP_QUERY.holdMs)
				const report = await run
				expect(report).toMatchObject({ ok: true, result: { outcome: 'ok', ended: 'drained', groupFetch: { why: 'first', result: 'cut', ms: expect.any(Number) } } })
				expect(report).not.toHaveProperty('result.groupFetch.count')
				expect(lastOf(h)?.retry).toBe('unanswered')
				expect(lines.find((l) => l.kind === 'sync')).toMatchObject({ run: 'ok', outcome: 'ok', groupFetch: { result: 'cut' } })
				expect(lines.methods.at(-1)).toBe('log') // a slow answer is not an error level line
				expect(h.wa.last.calls.filter((call) => call === 'groups')).toHaveLength(1)
				await flush()
				expect(vi.getTimerCount()).toBe(0) // Baileys keeps the query waiting across the service's own end(); the intake ends it
				h.wa.last.answerGroups([metadata(GROUP, 'Too late')])
				await settle(10_000)
				expect(groupRow(h.sql, GROUP)?.name).toBeNull()
			},
			{ groupsAskedAt: null },
		))

	it('stores an answer that comes after the hold while the run is still open, and counts it', () =>
		inAccount(
			'groups-late',
			async (h) => {
				h.account.sync.timing = { ...SYNC_TIMING, quietMs: 3 * GROUP_QUERY.holdMs } // something else keeps the run open past the hold
				seedUnnamed(h.sql)
				const { run } = await startRun(h)
				await openQueue(h)
				h.wa.last.queueSent()
				await settle(GROUP_QUERY.holdMs + 5_000)
				h.wa.last.answerGroups([metadata(GROUP, 'Trip planning'), metadata(OTHER, 'Book club')])
				await settle(3 * GROUP_QUERY.holdMs)
				const report = await run
				expect(report).toMatchObject({ ok: true, result: { groupFetch: { result: 'ok', count: 2 } } })
				expect(report.ok && report.result.groupFetch?.ms).toBeGreaterThan(GROUP_QUERY.holdMs)
				expect(groupRow(h.sql, GROUP)?.name).toBe('Trip planning')
				expect(lastOf(h)?.retry).toBeNull()
			},
			{ groupsAskedAt: null },
		))

	it("times the query out at the run's deadline, never records Baileys' empty answer, and leaves no timer", () =>
		inAccount(
			'groups-timeout',
			async (h) => {
				h.account.sync.timing = { ...SYNC_TIMING, quietMs: 2 * SYNC_TIMING.deadlineMs } // the run stays open to its deadline
				seedUnnamed(h.sql)
				const { run } = await startRun(h)
				await openQueue(h)
				h.wa.last.queueSent()
				await settle(SYNC_TIMING.deadlineMs + 100)
				const report = await run
				expect(report).toMatchObject({ ok: true, result: { outcome: 'partial', ended: 'deadline', groupFetch: { why: 'first', result: 'timeout' } } })
				expect(report).not.toHaveProperty('result.groupFetch.count')
				expect(report.ok && report.result.counters.unknownChats).toBe(0) // no groups.update at all, empty or not
				expect(lastOf(h)?.retry).toBe('unanswered')
				await flush()
				expect(vi.getTimerCount()).toBe(0)
			},
			{ groupsAskedAt: null },
		))

	it.each(['403', '408'])('counts a query refused with code %s as failed, never as a timeout, records the attempt, and goes on', (code) =>
		inAccount(
			`groups-refused-${code}`,
			async (h) => {
				const lines = captureLogs()
				const { run } = await sync(h, async () => {
					h.wa.last.refuseGroups('forbidden', code)
					await flush()
				})
				expect(await run).toMatchObject({ ok: true, result: { outcome: 'ok', groupFetch: { why: 'first', result: 'failed', ms: expect.any(Number) } } })
				expect(lastOf(h)?.retry).toBe('unanswered')
				expect(JSON.stringify(lines)).not.toContain('forbidden') // the closed fields carry no text
				expect(vi.getTimerCount()).toBe(0)
			},
			{ groupsAskedAt: null },
		))

	it("ends Baileys' wait for the answer when the send fails, so no timer outlives the run", () =>
		inAccount(
			'groups-send-failed',
			async (h) => {
				const { run } = await startRun(h)
				await openQueue(h)
				h.wa.last.sendNode = fail('Connection Closed')
				h.wa.last.queueSent()
				await flush()
				expect(h.wa.last.calls).toContain('groups')
				await settle(SYNC_TIMING.quietMs + 1_000)
				expect(await run).toMatchObject({ ok: true, result: { groupFetch: { why: 'first', result: 'failed' } } })
				expect(lastOf(h)?.retry).toBe('unanswered')
				await flush()
				expect(vi.getTimerCount()).toBe(0)
			},
			{ groupsAskedAt: null },
		))

	it("does not ask when less than the hold's bound is left before the run's deadline, says so, and records no attempt, so the next run asks", () =>
		inAccount(
			'groups-no-time',
			async (h) => {
				const lines = captureLogs()
				h.account.sync.timing = { ...SYNC_TIMING, quietWithoutFlagMs: 2 * SYNC_TIMING.deadlineMs } // the flag comes late
				const { run } = await startRun(h)
				await openQueue(h)
				await settle(SYNC_TIMING.deadlineMs - GROUP_QUERY.holdMs + 1_000)
				h.wa.last.queueSent()
				await settle(GROUP_QUERY.holdMs)
				expect(await run).toMatchObject({ ok: true, result: { groupFetch: { why: 'first', result: 'late', ms: 0 } } })
				expect(h.wa.last.calls).not.toContain('groups')
				expect(lines.find((l) => l.kind === 'sync')).toMatchObject({ groupFetch: { why: 'first', result: 'late' } })
				expect(lastOf(h)).toBeNull()
				await flush()
				expect(vi.getTimerCount()).toBe(0)
			},
			{ groupsAskedAt: null },
		))

	it('is ended by a close from WhatsApp too, which rejects it, records the attempt, and leaves no timer', () =>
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
				expect(lastOf(h)?.retry).toBe('unanswered')
				await settle(1) // the flush Baileys sets 0 ms after the flag
				expect(vi.getTimerCount()).toBe(0)
			},
			{ groupsAskedAt: null },
		))

	it('leaves no timer when a logout ends the run with the query in flight, though Baileys keeps a query waiting across its own end()', () =>
		inAccount(
			'groups-logout',
			async (h) => {
				const { run } = await startRun(h)
				await openQueue(h)
				h.wa.last.queueSent()
				await flush()
				expect(h.wa.last.calls).toContain('groups')
				const loggedOut = h.account.execute('auth.logout', { force: false }, ALL_SCOPES)
				await flush()
				expect(await run).toMatchObject({ ok: false, failure: { code: 'conflict' } })
				await loggedOut
				await settle(1) // the flush Baileys sets 0 ms after the flag
				expect(vi.getTimerCount()).toBe(0)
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
	it('is nothing for a run that does not ask, the attempt and the changed chats for one that stores, and the attempt alone for one that changes nothing', () =>
		inAccount('groups-rows', async (h) => {
			seedUnnamed(h.sql)
			const groups = [metadata(GROUP, 'Trip planning'), metadata(OTHER, 'Book club')]
			const store = new GroupFetchStore(h.sql)
			const cost = async (ageMs: number, during?: () => Promise<void>) => {
				await pastCooldown()
				store.record(Date.now() - ageMs, { why: 'stale', result: 'ok' }) // through the harness's own counter, so only the run's rows are counted below
				return rowsOf(h, async () => {
					await (await sync(h, during)).run
				})
			}
			const answer = async () => {
				h.wa.last.answerGroups(groups)
				await flush()
			}
			const quiet = await cost(60_000)
			const stored = await cost(GROUP_QUERY.everyMs + 1_000, answer)
			const unchanged = await cost(GROUP_QUERY.everyMs + 1_000, answer)
			expect(quiet).toBe(4) // sync_state at the start and the end, and the alarm: the fixed cost of a run
			expect(stored - quiet).toBe(1 + 2) // the attempt, and one chat row for each group (its name and its members in one update)
			expect(unchanged - quiet).toBe(1) // the attempt alone: ingest of the same groups again writes no row
		}))
})
