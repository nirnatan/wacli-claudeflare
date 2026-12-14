import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { message, upsert } from './fixtures/events'
import { flush } from './helpers'
import { inAccount, openQueue, settle, startRun } from './sync-helpers'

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
			const first = await startRun(h)
			await openQueue(h)
			h.wa.last.deliver('messages.upsert', append(...CHATS.map((chat, i) => message({ id: `F${i}`, chat, at: i, text: 'hello' }))))
			h.wa.last.queueSent()
			await settle(3_000)
			await first.run

			// The measured run: a gap's queue of 100 messages in one map, then 30 live messages, each in its own map as Baileys flushes about every 100 ms.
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
			expect(result).toMatchObject({ messagesStored: 130, failures: 0, ended: 'drained' })
			const total = rows() - beforeRun
			// 100 queued messages in one map to 10 chats: 4 a message, 2 a chat, 2 of FTS5 allowance a message = 620. 30 live messages, one to a map: (4 + 2 + 2) each = 240.
			expect(fixed).toBe(4) // the run's start and end writes of sync_state, and the alarm: 96 runs a day at 15 minutes is 384 rows
			expect(total - fixed).toBe(620 + 240)
			expect(result.rowsWritten).toBe(total - 2) // the count in the result stops before the final write of sync_state and the alarm
		}))
})
