import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { message, upsert } from './fixtures/events'
import { flush } from './helpers'
import { SYNC_TIMING } from '../src/wa/sync-run'
import { inAccount, openQueue, pastCooldown, settle, startRun } from './sync-helpers'

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
})

const append = (...messages: ReturnType<typeof message>[]) => ({ ...upsert(...messages)['messages.upsert'], type: 'append' as const })
const CHATS = Array.from({ length: 10 }, (_v, i) => `1555000${String(1000 + i)}@s.whatsapp.net`)

describe('what a realistic run costs in rows (PLAN.md, "Free tier budget")', () => {
	it('is the fixed cost of an empty run, then 4 rows a text message plus 2 a chat a map and 2 of allowance, ingesting each map as it arrives', () =>
		inAccount('budget-real', async (h) => {
			// An empty run: the fixed cost of a sync, whatever arrives, counted from before it starts to after its alarm is set.
			const rows = () => h.account.sync.status().budget.rows
			const beforeIdle = rows()
			const empty = await startRun(h)
			await openQueue(h)
			h.wa.last.queueSent()
			await settle(3_000)
			const idle = await empty.run
			if (!idle.ok) throw new Error('the empty run failed')
			const fixed = rows() - beforeIdle

			// A first run creates the ten chats, so the next one measures the steady state.
			await pastCooldown()
			const first = await startRun(h)
			await openQueue(h)
			h.wa.last.deliver('messages.upsert', append(...CHATS.map((chat, i) => message({ id: `F${i}`, chat, at: i, text: 'hello' }))))
			h.wa.last.queueSent()
			await settle(3_000)
			await first.run

			// The measured run: a gap's queue of 100 messages in one map, then 30 live messages, each in its own map as Baileys flushes about every 100 ms.
			await pastCooldown()
			const beforeRun = rows()
			const { run } = await startRun(h)
			await openQueue(h)
			const queued = Array.from({ length: 100 }, (_v, i) => message({ id: `Q${i}`, chat: CHATS[i % 10], at: 100 + i, text: `queued message ${i}` }))
			h.wa.last.deliver('messages.upsert', append(...queued))
			h.wa.last.queueSent()
			await settle(500)
			for (let i = 0; i < 30; i++) {
				const live = message({ id: `L${i}`, chat: CHATS[i % 10], at: 300 + i, text: `live message ${i}` })
				void h.wa.last.liveMessage('messages.upsert', { messages: [live], type: 'notify' })
				await flush()
				await settle(150)
			}
			await settle(3_000)
			const report = await run
			if (!report.ok) throw new Error('the measured run failed')
			const { result } = report
			expect(result).toMatchObject({ messagesStored: 130, counters: { failures: 0 }, ended: 'drained' })
			const total = rows() - beforeRun
			// 100 queued messages in one map to 10 chats: 4 a message, 2 a chat, 2 of FTS5 allowance a message = 620. 30 live messages, one to a map: (4 + 2 + 2) each = 240.
			expect(fixed).toBe(4) // the run's start and end writes of sync_state, and the alarm: 96 runs a day at 15 minutes is 384 rows
			expect(total - fixed).toBe(620 + 240)
			expect(result.counters.rowsWritten).toBe(total - 2) // the count in the result stops before the final write of sync_state and the alarm
		}))
	it('costs nothing more when the queue arrives within a tick, and at most the one-message-a-map figure when each tick writes its own map', () =>
		inAccount('budget-ticks', async (h) => {
			const rows = () => h.account.sync.status().budget.rows
			const run = async (deliver: (round: number) => Promise<void>) => {
				await pastCooldown()
				const before = rows()
				const started = await startRun(h)
				await openQueue(h)
				await deliver(0)
				h.wa.last.queueSent()
				await settle(3_000)
				const report = await started.run
				if (!report.ok) throw new Error('the run failed')
				return rows() - before
			}
			const tenEach = (round: number) => CHATS.map((chat, i) => message({ id: `R${round}-${i}`, chat, at: round * 10 + i, text: `message ${round}-${i}` }))
			const fixed = await run(async () => {})
			await run(async () => {
				await Promise.all(tenEach(0).map((m) => h.wa.last.receive(m)))
			}) // creates the ten chats
			const oneTick = await run(async () => {
				for (let round = 1; round <= 10; round++) for (const m of tenEach(round)) void h.wa.last.receive(m)
				await flush()
			})
			const tenTicks = await run(async () => {
				for (let round = 11; round <= 20; round++) {
					for (const m of tenEach(round)) void h.wa.last.receive(m)
					await flush()
					await settle(SYNC_TIMING.pollMs)
				}
			})
			expect((oneTick - fixed) / 100).toBe(6.2) // one map: 4 a message, 2 of allowance, 2 a chat once
			expect((tenTicks - fixed) / 100).toBe(8) // ten maps, each touching every chat once: what one message to a map costs
		}))
})
