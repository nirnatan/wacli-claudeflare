import { describe, expect, it } from 'vitest'
import { Sql } from '../../src/db/sql'
import { insertMessage } from '../../src/store/messages'
import { shapedMessage } from './baileys-messages'
import { aChat, withStore } from './helpers'

const T = 1_765_584_000_000

describe('shapedMessage', () => {
	it('builds the shapes of a real chat, with text only where Baileys would find some', () => {
		const kinds = new Map<string, number>()
		let withText = 0
		for (let i = 0; i < 400; i++) {
			const { row } = shapedMessage(i, 1 as never, T + i * 1000)
			kinds.set(row.kind, (kinds.get(row.kind) ?? 0) + 1)
			if (row.text) withText++
			expect(row.raw?.length).toBeGreaterThan(40)
		}
		expect([...kinds.keys()].sort()).toEqual(['audio', 'document', 'image', 'sticker', 'text', 'video'])
		expect(kinds.get('text')).toBeGreaterThan(230)
		expect(withText).toBeGreaterThan(250)
		expect(withText).toBeLessThan(400)
	})

	it('is the same on every run', () => {
		expect(shapedMessage(7, 1 as never, T).row).toEqual(shapedMessage(7, 1 as never, T).row)
		expect(shapedMessage(7, 1 as never, T).row.waId).not.toBe(shapedMessage(8, 1 as never, T).row.waId)
	})
})

describe('storage per message', () => {
	const sizeOf = (withRaw: boolean) =>
		withStore((sql: Sql) => {
			const chat = aChat(sql)
			const empty = sql.databaseSize
			sql.transaction(() => {
				for (let i = 0; i < 1000; i++) {
					const { row } = shapedMessage(i, chat, T + i * 1000)
					insertMessage(sql, withRaw ? row : { ...row, raw: null })
				}
			})
			return { bytes: (sql.databaseSize - empty) / 1000, raw: sql.all<{ n: number }>('SELECT sum(length(raw)) / 1000.0 AS n FROM messages')[0]?.n ?? 0 }
		})

	it('is a few hundred bytes without the raw payload, and the payload costs about what it measures', async () => {
		const lean = await sizeOf(false)
		const full = await sizeOf(true)
		console.log('STORAGE_BYTES_PER_MESSAGE', JSON.stringify({ withoutRaw: lean.bytes, withRaw: full.bytes, rawPayload: full.raw }))
		expect(lean.bytes).toBeGreaterThan(150)
		expect(lean.bytes).toBeLessThan(700)
		expect(full.bytes - lean.bytes).toBeGreaterThan(full.raw * 0.8)
		expect(full.bytes - lean.bytes).toBeLessThan(full.raw * 1.4)
		expect(full.bytes * 10_000 * 365).toBeLessThan(1024 ** 3 * 5) // a year at 10,000 a day stays far from 5 GB per account; the 1 GB case is in PLAN.md
	})
})
