import { describe, expect, it } from 'vitest'
import { upsertChat } from '../../src/store/chats'
import { scanMessageRow } from '../../src/store/messages-query'
import { upsertMessage } from '../../src/store/messages'
import { ensureSchema } from '../../src/store/schema'
import { buildSearchFtsQuery } from '../../src/store/search'
import type { SearchFtsVariant } from '../../src/store/search'
import { type Params, type SearchMessagesParams, ZERO_SEARCH_MESSAGES_PARAMS } from '../../src/store/types'
import { withZero } from '../../src/store/util'
import { withStore } from './harness'
import { ORACLE_NOW_SECONDS } from './normalize'

const WORDS = ['invoice', 'meeting', 'café', 'lunch', 'photo', 'report', 'מסמך', 'project']
const BASE_TS = ORACLE_NOW_SECONDS

describe('FTS-first search', () => {
	it('returns the same rows in the same order as wacli\'s original query text', async () => {
		const outcomes = await withStore((db) => {
			ensureSchema(db)
			for (const chat of ['a@s.whatsapp.net', 'b@s.whatsapp.net', 'c@g.us']) upsertChat(db, chat, chat.endsWith('g.us') ? 'group' : 'dm', chat, new Date(BASE_TS * 1000))
			for (let i = 0; i < 300; i++) {
				const chat = ['a@s.whatsapp.net', 'b@s.whatsapp.net', 'c@g.us'][i % 3] ?? ''
				upsertMessage(db, {
					chatJID: chat,
					msgID: `m${i}`,
					senderJID: i % 2 === 0 ? 'a@s.whatsapp.net' : 'b@s.whatsapp.net',
					timestamp: new Date((BASE_TS + i * 60) * 1000),
					text: `${WORDS[i % WORDS.length]} ${WORDS[(i * 3 + 1) % WORDS.length]} note ${i}`,
					mediaType: i % 7 === 0 ? 'image' : '',
					isForwarded: i % 5 === 0,
				})
			}
			const cases: Params<SearchMessagesParams, 'query'>[] = [
				{ query: 'invoice' },
				{ query: 'invoice', chatJID: 'a@s.whatsapp.net' },
				{ query: 'meeting lunch', chatJIDs: ['a@s.whatsapp.net', 'c@g.us'] },
				{ query: 'cafe', after: new Date((BASE_TS + 3000) * 1000) },
				{ query: 'report', before: new Date((BASE_TS + 9000) * 1000) },
				{ query: 'project', chatJID: 'b@s.whatsapp.net', after: new Date((BASE_TS + 600) * 1000), before: new Date((BASE_TS + 12_000) * 1000) },
				{ query: 'מסמך', chatJID: 'c@g.us', from: 'a@s.whatsapp.net', hasMedia: true },
				{ query: 'note', chatJID: 'a@s.whatsapp.net', forwarded: true, type: 'image' },
			]
			const run = (p: Params<SearchMessagesParams, 'query'>, variant: SearchFtsVariant): string[] => {
				const q = buildSearchFtsQuery(withZero(ZERO_SEARCH_MESSAGES_PARAMS, { ...p, limit: 1000 }), variant)
				return db.query(q.sql, q.args, scanMessageRow).map((m) => `${m.message.chatJID}/${m.message.msgID}`)
			}
			return { rows: cases.map((p) => ({ original: run(p, 'original'), ftsFirst: run(p, 'ftsFirst') })) }
		})
		for (const { original, ftsFirst } of outcomes.rows) {
			expect(ftsFirst).toEqual(original)
		}
		expect(outcomes.rows.some((r) => r.original.length > 5)).toBe(true) // the cases are not vacuous
		expect(outcomes.rows.filter((r) => r.original.length > 0).length).toBeGreaterThanOrEqual(6)
	})
})
