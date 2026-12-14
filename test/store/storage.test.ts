import { describe, expect, it } from 'vitest'
import { findChat } from '../../src/store/chats'
import { run, upsert } from '../fixtures/events'
import { shapedMessage } from './baileys-messages'
import { withStore } from './helpers'

const T = 1_765_584_000_000

/** The messages `from` to `from + count`, as the maps of 100 a sync delivers them. */
const maps = (count: number) => Array.from({ length: count / 100 }, (_m, m) => upsert(...Array.from({ length: 100 }, (_i, i) => shapedMessage(m * 100 + i, T + (m * 100 + i) * 1000))))

describe('shapedMessage', () => {
	it('builds the shapes of a real chat, which ingest reads as the kinds and text a real sync would store', () =>
		withStore((sql) => {
			for (const events of maps(400)) run(sql, events, { receivedAt: T + 2_000_000 })
			const kinds = Object.fromEntries(sql.all<{ kind: string; n: number }>('SELECT kind, count(*) AS n FROM messages GROUP BY kind').map((r) => [r.kind, r.n]))
			expect(Object.keys(kinds).sort()).toEqual(['audio', 'document', 'image', 'sticker', 'text', 'video'])
			expect(kinds.text).toBeGreaterThan(230)
			const withText = sql.all<{ n: number }>('SELECT count(*) AS n FROM messages WHERE text IS NOT NULL')[0]!.n
			expect(withText).toBeGreaterThan(250)
			expect(withText).toBeLessThan(400)
			expect(sql.all<{ n: number }>('SELECT count(*) AS n FROM messages WHERE length(raw) > 40')[0]!.n).toBe(400)
		}))

	it('is the same on every run', () => {
		expect(shapedMessage(7, T).key.id).toBe(shapedMessage(7, T).key.id)
		expect(shapedMessage(7, T).key.id).not.toBe(shapedMessage(8, T).key.id)
	})
})

describe('storage per message, through ingest', () => {
	const sizeOf = (raw: 'all' | 'media' | 'none') =>
		withStore((sql) => {
			for (const events of maps(100)) run(sql, events, { receivedAt: T + 2_000_000, raw }) // the chat and the schema are in the base size
			const empty = sql.databaseSize
			for (const events of maps(1000).slice(1)) run(sql, events, { receivedAt: T + 2_000_000, raw })
			const stored = sql.all<{ n: number }>('SELECT count(*) AS n FROM messages')[0]!.n
			expect(stored).toBe(1000)
			expect(findChat(sql, ['15550001111@s.whatsapp.net'])).not.toBeNull()
			return { bytes: (sql.databaseSize - empty) / 900, raw: sql.all<{ n: number }>('SELECT sum(length(raw)) / 1000.0 AS n FROM messages')[0]?.n ?? 0 }
		})

	it('is a few hundred bytes without the raw payload, and the payload costs about what it measures', async () => {
		const lean = await sizeOf('none')
		const full = await sizeOf('all')
		const media = await sizeOf('media')
		console.log('STORAGE_BYTES_PER_MESSAGE', JSON.stringify({ withoutRaw: lean.bytes, withRaw: full.bytes, mediaOnly: media.bytes, rawPayload: full.raw }))
		expect(lean.bytes).toBeGreaterThan(150)
		expect(lean.bytes).toBeLessThan(700)
		expect(full.bytes - lean.bytes).toBeGreaterThan(full.raw * 0.8)
		expect(full.bytes - lean.bytes).toBeLessThan(full.raw * 1.4)
		expect(media.bytes).toBeGreaterThan(lean.bytes)
		expect(media.bytes).toBeLessThan(full.bytes)
		expect(full.bytes * 10_000 * 365).toBeLessThan(1024 ** 3 * 5) // a year at 10,000 a day stays far from 5 GB per account; the 1 GB case is in PLAN.md
	})

	it('leaves the thumbnails out of raw, the largest part of a photo', () =>
		withStore((sql) => {
			run(sql, upsert(shapedMessage(0, T), shapedMessage(1, T + 1000), shapedMessage(2, T + 2000)), { receivedAt: T + 2_000_000 })
			expect(sql.all<{ n: number }>("SELECT count(*) AS n FROM messages WHERE kind IN ('image', 'video', 'document') AND length(raw) > 1200")[0]!.n).toBe(0)
		}))
})
