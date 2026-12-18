import { proto } from 'baileys'
import { describe, expect, it, vi } from 'vitest'
import { describeContent } from '../../src/ingest/content'
import { run, upsert } from '../fixtures/events'
import { shapedMessage } from './baileys-messages'
import { withStore } from './helpers'

const T = 1_765_584_000_000

/** Measured 2026-12-14, 1,000 messages of `shapedMessage` (40% our own, no polls): PLAN.md ("Free tier budget", "Decisions for you") quotes these. */
const STORAGE = { none: { bytes: 287, raw: 0 }, all: { bytes: 683, raw: 360 }, mediaPollsAndOwn: { bytes: 569, raw: 254 } }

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
	type Keep = 'all' | 'none' | 'mediaPollsAndOwn'
	const keeps = (info: proto.IWebMessageInfo, keep: Keep): boolean =>
		keep === 'all' || (keep === 'mediaPollsAndOwn' && (Boolean(info.key?.fromMe) || ['image', 'video', 'audio', 'document', 'sticker', 'poll'].includes(describeContent(info.message).kind)))

	/** Bytes per message over the 900 messages after the first 100 (whose map makes the chat), and the `raw` bytes per message of the same 900. */
	const sizeOf = (keep: Keep) =>
		withStore((sql) => {
			const encode = proto.WebMessageInfo.encode.bind(proto.WebMessageInfo)
			const spy = vi.spyOn(proto.WebMessageInfo, 'encode').mockImplementation((info, writer) => (keeps(info, keep) ? encode(info, writer) : ({ finish: () => new Uint8Array(0) } as never))) // ingest keeps raw for every message; this measures what it would cost to keep less
			const rawBytes = () => sql.all<{ n: number }>('SELECT coalesce(sum(length(raw)), 0) AS n FROM messages')[0]!.n
			const [first, ...rest] = maps(1000)
			let size: number, raw: number
			try {
				run(sql, first!, { receivedAt: T + 2_000_000 })
				;[size, raw] = [sql.databaseSize, rawBytes()]
				for (const events of rest) run(sql, events, { receivedAt: T + 2_000_000 })
			} finally {
				spy.mockRestore() // Baileys' module is shared with the files that run after this one
			}
			expect(sql.all<{ n: number }>('SELECT count(*) AS n FROM messages')[0]!.n).toBe(1000)
			return { bytes: Math.round((sql.databaseSize - size) / 900), raw: Math.round((rawBytes() - raw) / 900) }
		})

	it('is the figure PLAN.md gives: per message without raw, with it, and with it only for media, polls and our own messages', async () => {
		const sizes = { none: await sizeOf('none'), all: await sizeOf('all'), mediaPollsAndOwn: await sizeOf('mediaPollsAndOwn') }
		expect(sizes).toEqual(STORAGE)
		expect(sizes.all.bytes - sizes.none.bytes).toBeGreaterThan(sizes.all.raw * 0.8) // what the payload adds is about its own size
		expect(sizes.all.bytes - sizes.none.bytes).toBeLessThan(sizes.all.raw * 1.4)
	})

	it('leaves the thumbnails out of raw, the largest part of a photo', () =>
		withStore((sql) => {
			run(sql, upsert(shapedMessage(0, T), shapedMessage(1, T + 1000), shapedMessage(2, T + 2000)), { receivedAt: T + 2_000_000 })
			expect(sql.all<{ n: number }>("SELECT count(*) AS n FROM messages WHERE kind IN ('image', 'video', 'document') AND length(raw) > 1200")[0]!.n).toBe(0)
		}))
})
