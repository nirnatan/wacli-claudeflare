import { describe, expect, it } from 'vitest'
import { ensureChat, fillChatJids, findChat, findChats, getChat, getChats, listChats, normalizeJids, updateChat } from '../../src/store/chats'
import { chatCursor } from '../../src/store/ids'
import type { ChatId, GroupMeta } from '../../src/store/types'
import { rowsOf, withStore } from './helpers'

const PN = '15550001111@s.whatsapp.net'
const LID = '24680135792468@lid'
const PN2 = '15550002222@s.whatsapp.net'
const GROUP = '120363000000000001@g.us'

describe('ensureChat', () => {
	it('creates a one-to-one chat under the first JID, with the other form as its alt', () =>
		withStore((sql) => {
			const { row, created, split } = ensureChat(sql, [LID, PN], 10)
			expect(created).toBe(true)
			expect(split).toBe(false)
			expect(row).toMatchObject({ jid: LID, altJid: PN, kind: 'dm', name: null, lastMessageAt: 0, unreadCount: 0, archived: false, pinnedAt: null, mutedUntil: null, groupMeta: null, updatedAt: 10 })
			expect(getChat(sql, row.id)).toEqual(row)
		}))

	it('writes nothing when the same chat is ensured again, by either form', () =>
		withStore((sql) => {
			const first = ensureChat(sql, [LID, PN], 10).row
			const again = rowsOf(sql, () => [ensureChat(sql, [LID, PN], 20), ensureChat(sql, [PN], 20), ensureChat(sql, [LID], 20), ensureChat(sql, [PN, LID], 20)])
			expect(again.written).toBe(0)
			expect(again.value.map((r) => r.row.id)).toEqual([first.id, first.id, first.id, first.id])
			expect(again.value.map((r) => r.created)).toEqual([false, false, false, false])
			expect(again.value[3]?.row.jid).toBe(LID) // the jid is the form first seen, whatever the order of a later call
		}))

	it('treats a JID with a device suffix as the same chat', () =>
		withStore((sql) => {
			const first = ensureChat(sql, ['15550001111:7@s.whatsapp.net'], 1).row
			expect(first.jid).toBe(PN)
			expect(ensureChat(sql, [PN], 2).row.id).toBe(first.id)
		}))

	it('finds a chat first seen by phone number when a message names it by LID with the phone number as alt', () =>
		withStore((sql) => {
			const first = ensureChat(sql, [PN], 1).row
			expect(first.altJid).toBeNull()
			const found = ensureChat(sql, [LID, PN], 2)
			expect(found.created).toBe(false)
			expect(found.row.id).toBe(first.id)
			expect(found.row).toMatchObject({ jid: PN, altJid: LID, updatedAt: 2 })
			expect(getChat(sql, first.id)).toEqual(found.row)
			expect(ensureChat(sql, [LID], 3).row.id).toBe(first.id) // and a later message with the LID alone finds it
		}))

	it('finds a chat first seen by LID when only the phone number is given, and fills the LID when the mapping is later given', () =>
		withStore((sql) => {
			const first = ensureChat(sql, [LID], 1).row
			expect(ensureChat(sql, [LID, PN], 2).row).toMatchObject({ id: first.id, jid: LID, altJid: PN })
			expect(ensureChat(sql, [PN], 3).row.id).toBe(first.id)
		}))

	it('never merges two rows a mapping joins: the first JID that matches wins, nothing is filled, and the split is reported', () =>
		withStore((sql) => {
			const byPhone = ensureChat(sql, [PN], 1).row
			const byLid = ensureChat(sql, [LID], 1).row
			expect(byPhone.id).not.toBe(byLid.id)
			const joined = ensureChat(sql, [LID, PN], 2)
			expect(joined).toMatchObject({ created: false, split: true })
			expect(joined.row.id).toBe(byLid.id) // LID came first
			expect(ensureChat(sql, [PN, LID], 2).row.id).toBe(byPhone.id)
			expect(sql.all('SELECT jid, alt_jid FROM chats ORDER BY id')).toEqual([{ jid: PN, alt_jid: null }, { jid: LID, alt_jid: null }])
			expect(findChat(sql, [LID, PN])).toMatchObject({ split: true })
			expect(findChat(sql, [LID])).toMatchObject({ split: false })
		}))

	it('does not replace an alt it already has, and fills nothing for a second JID of the same form', () =>
		withStore((sql) => {
			const first = ensureChat(sql, [LID, PN], 1).row
			expect(ensureChat(sql, [LID, PN2], 2).row).toMatchObject({ id: first.id, altJid: PN })
			const second = ensureChat(sql, [PN2], 3).row
			expect(ensureChat(sql, [PN2, PN2], 4).row).toMatchObject({ id: second.id, altJid: null })
			expect(ensureChat(sql, [PN2, '15550003333@s.whatsapp.net'], 5).row).toMatchObject({ id: second.id, altJid: null }) // another phone number is not the other form
		}))

	it('gives a group, a newsletter and a broadcast list their own kind and no alt', () =>
		withStore((sql) => {
			const kinds = [GROUP, '120363000000000002@newsletter', '12345@broadcast'].map((jid) => ensureChat(sql, [jid, PN], 1).row)
			expect(kinds.map((r) => [r.kind, r.altJid])).toEqual([['group', null], ['newsletter', null], ['broadcast', null]])
		}))

	it('does not fill a group with a form of the other kind', () =>
		withStore((sql) => {
			const group = ensureChat(sql, [GROUP], 1).row
			expect(ensureChat(sql, [GROUP, LID], 2).row).toMatchObject({ id: group.id, altJid: null })
		}))

	it('refuses a call with no valid JID', () =>
		withStore((sql) => {
			expect(() => ensureChat(sql, [], 1)).toThrow(RangeError)
			expect(() => ensureChat(sql, ['', 'nonsense'], 1)).toThrow('a chat needs a valid JID')
			expect(findChat(sql, ['nonsense'])).toBeNull()
		}))

	it('treats a legacy c.us JID as a phone number', () => {
		expect(normalizeJids(['15550001111@c.us', PN, 'x'])).toEqual([PN])
	})
})

describe('updateChat', () => {
	const group = (sql: Parameters<Parameters<typeof withStore>[0]>[0]) => ensureChat(sql, [GROUP], 1).row

	it('writes only the columns that differ, and a repeat writes no rows', () =>
		withStore((sql) => {
			const chat = group(sql)
			const patch = { name: 'Family', unreadCount: 3, archived: true, pinnedAt: 5, mutedUntil: 9 }
			const first = rowsOf(sql, () => updateChat(sql, chat.id, patch, 10))
			expect(first.value).toMatchObject({ ...patch, updatedAt: 10 })
			expect(first.written).toBe(1) // none of these columns is indexed
			const again = rowsOf(sql, () => updateChat(sql, chat.id, patch, 20))
			expect(again.written).toBe(0)
			expect(again.value?.updatedAt).toBe(10) // an update that changed nothing is not an update
		}))

	it('raises lastMessageAt and never lowers it', () =>
		withStore((sql) => {
			const chat = group(sql)
			expect(updateChat(sql, chat.id, { lastMessageAt: 100 }, 2)?.lastMessageAt).toBe(100)
			expect(rowsOf(sql, () => updateChat(sql, chat.id, { lastMessageAt: 50 }, 3)).written).toBe(0)
			expect(getChat(sql, chat.id)?.lastMessageAt).toBe(100)
			expect(updateChat(sql, chat.id, { lastMessageAt: 150, unreadCount: 2 }, 4)).toMatchObject({ lastMessageAt: 150, unreadCount: 2 })
		}))

	it('clears a value given as null and leaves one left out', () =>
		withStore((sql) => {
			const chat = group(sql)
			updateChat(sql, chat.id, { name: 'A', pinnedAt: 5 }, 2)
			expect(updateChat(sql, chat.id, { pinnedAt: null }, 3)).toMatchObject({ name: 'A', pinnedAt: null })
			expect(updateChat(sql, chat.id, { name: null }, 4)).toMatchObject({ name: null })
			expect(updateChat(sql, chat.id, { archived: true }, 5)?.archived).toBe(true)
			expect(updateChat(sql, chat.id, { archived: false }, 6)?.archived).toBe(false)
		}))

	it('stores the group details as JSON and writes nothing when they have not changed', () =>
		withStore((sql) => {
			const chat = group(sql)
			const meta: GroupMeta = { subject: 'Family', description: null, owner: PN, addressingMode: 'lid', participants: [{ jid: PN, altJid: LID, admin: 'superadmin' }, { jid: PN2, altJid: null, admin: null }] }
			expect(updateChat(sql, chat.id, { groupMeta: meta }, 2)?.groupMeta).toEqual(meta)
			expect(rowsOf(sql, () => updateChat(sql, chat.id, { groupMeta: structuredClone(meta) }, 3)).written).toBe(0)
			const changed = { ...meta, participants: [] }
			expect(updateChat(sql, chat.id, { groupMeta: changed }, 4)?.groupMeta).toEqual(changed)
			expect(updateChat(sql, chat.id, { groupMeta: null }, 5)?.groupMeta).toBeNull()
		}))

	it('says so when the chat does not exist', () =>
		withStore((sql) => {
			expect(updateChat(sql, 99 as ChatId, { name: 'x' }, 1)).toBeNull()
			expect(getChat(sql, 99 as ChatId)).toBeNull()
		}))
})

describe('listChats', () => {
	const seed = (sql: Parameters<Parameters<typeof withStore>[0]>[0], count: number, ties = 1) => {
		const ids: ChatId[] = []
		for (let i = 0; i < count; i++) {
			const jid = i % 3 === 0 ? `${100 + i}@g.us` : `${15550000000 + i}@s.whatsapp.net`
			const chat = ensureChat(sql, [jid], 1).row
			updateChat(sql, chat.id, { lastMessageAt: 1000 + Math.floor(i / ties) }, 2)
			ids.push(chat.id)
		}
		return ids
	}

	const walk = (sql: Parameters<Parameters<typeof withStore>[0]>[0], limit: number, kind?: 'group' | 'dm') => {
		const pages: ChatId[][] = []
		let after = null as ReturnType<typeof chatCursor.decode>
		for (;;) {
			const page = listChats(sql, { kind, after, limit })
			pages.push(page.items.map((c) => c.id))
			if (page.nextCursor === null) return pages
			after = chatCursor.decode(page.nextCursor)
			expect(after).not.toBeNull()
		}
	}

	it('lists the newest activity first and every chat once across pages, with more chats than a page', () =>
		withStore((sql) => {
			const ids = seed(sql, 120)
			const pages = walk(sql, 50)
			expect(pages.map((p) => p.length)).toEqual([50, 50, 20])
			expect(pages.flat()).toEqual([...ids].reverse())
		}))

	it('does not skip or repeat chats that share a last-message time', () =>
		withStore((sql) => {
			const ids = seed(sql, 60, 6) // ten chats at each time
			const pages = walk(sql, 7)
			expect(pages.flat()).toHaveLength(60)
			expect(new Set(pages.flat()).size).toBe(60)
			const newestFirst = pages.flat().map((id) => getChat(sql, id)).map((c) => [c?.lastMessageAt, c?.id])
			expect(newestFirst).toEqual([...newestFirst].sort((a, b) => Number(b[0]) - Number(a[0]) || Number(b[1]) - Number(a[1])))
			expect(new Set(ids).size).toBe(60)
		}))

	it('ends with no cursor on an exact multiple of the page size, and on an empty list', () =>
		withStore((sql) => {
			expect(listChats(sql, { after: null, limit: 10 })).toEqual({ items: [], nextCursor: null })
			seed(sql, 10)
			expect(listChats(sql, { after: null, limit: 10 }).nextCursor).toBeNull()
			expect(listChats(sql, { after: null, limit: 9 }).nextCursor).not.toBeNull()
		}))

	it('filters by kind and still pages through every chat of that kind', () =>
		withStore((sql) => {
			seed(sql, 90)
			const groups = walk(sql, 10, 'group').flat()
			expect(groups).toHaveLength(30)
			expect(groups.every((id) => getChat(sql, id)?.kind === 'group')).toBe(true)
			expect(walk(sql, 25, 'dm').flat()).toHaveLength(60)
		}))
})

describe('ensureChat for a group', () => {
	it('returns the group, never a one-to-one chat that holds a JID given after it', () =>
		withStore((sql) => {
			const dm = ensureChat(sql, [PN], 1).row
			const group = ensureChat(sql, [GROUP, PN], 1)
			expect(group).toMatchObject({ created: true, split: false, row: { jid: GROUP, altJid: null, kind: 'group' } })
			expect(group.row.id).not.toBe(dm.id)
			expect(ensureChat(sql, [GROUP, LID], 2)).toMatchObject({ created: false, split: false, row: { id: group.row.id, altJid: null } })
			expect(getChat(sql, dm.id)?.altJid).toBeNull()
		}))

	it('ignores a group JID given after a one-to-one chat\'s', () =>
		withStore((sql) => {
			const group = ensureChat(sql, [GROUP], 1).row
			const dm = ensureChat(sql, [PN, GROUP, LID], 1)
			expect(dm).toMatchObject({ created: true, split: false, row: { jid: PN, altJid: LID, kind: 'dm' } })
			expect(dm.row.id).not.toBe(group.id)
		}))
})

describe('fillChatJids', () => {
	it('fills the form a one-to-one chat lacks, in 2 rows, and a repeat writes none', () =>
		withStore((sql) => {
			const chat = ensureChat(sql, [PN], 1).row
			const filled = rowsOf(sql, () => fillChatJids(sql, { lid: LID, pn: PN }, 5))
			expect(filled.value).toEqual({ row: { ...chat, altJid: LID, updatedAt: 5 }, changed: true, split: false })
			expect(filled.written).toBe(2) // the row and its alt_jid index entry
			expect(getChat(sql, chat.id)).toEqual(filled.value?.row)
			const again = rowsOf(sql, () => fillChatJids(sql, { lid: LID, pn: PN }, 6))
			expect(again.value).toMatchObject({ changed: false, split: false })
			expect(again.written).toBe(0)
		}))

	it('fills a chat first seen by LID with its phone number, the device suffix dropped', () =>
		withStore((sql) => {
			const chat = ensureChat(sql, [LID], 1).row
			expect(fillChatJids(sql, { lid: LID, pn: '15550001111:3@s.whatsapp.net' }, 2)?.row).toMatchObject({ id: chat.id, jid: LID, altJid: PN })
		}))

	it('never creates a row', () =>
		withStore((sql) => {
			const none = rowsOf(sql, () => fillChatJids(sql, { lid: LID, pn: PN }, 1))
			expect(none.value).toBeNull()
			expect(none.written).toBe(0)
			expect(sql.all('SELECT id FROM chats')).toEqual([])
		}))

	it('reports a mapping that joins two rows as a split and fills neither', () =>
		withStore((sql) => {
			const byPn = ensureChat(sql, [PN], 1).row
			const byLid = ensureChat(sql, [LID], 1).row
			const joined = rowsOf(sql, () => fillChatJids(sql, { lid: LID, pn: PN }, 2))
			expect(joined.value).toMatchObject({ changed: false, split: true, row: { id: byLid.id } }) // the LID comes first
			expect(joined.written).toBe(0)
			expect([getChat(sql, byPn.id)?.altJid, getChat(sql, byLid.id)?.altJid]).toEqual([null, null])
		}))

	it('keeps an alt a chat already has', () =>
		withStore((sql) => {
			const chat = ensureChat(sql, [PN, LID], 1).row
			expect(fillChatJids(sql, { lid: '97531246809753@lid', pn: PN }, 2)).toMatchObject({ changed: false, row: { id: chat.id, altJid: LID } })
		}))
})

describe('updateChat with an unread count', () => {
	it('sets the count in the one update, floors it at 0, and writes nothing when it stays', () =>
		withStore((sql) => {
			const chat = ensureChat(sql, [PN], 1).row.id
			const up = rowsOf(sql, () => updateChat(sql, chat, { unreadCount: 3 }, 2))
			expect(up.written).toBe(1)
			expect(getChat(sql, chat)).toMatchObject({ unreadCount: 3, updatedAt: 2 })
			updateChat(sql, chat, { unreadCount: -5 }, 4)
			expect(getChat(sql, chat)).toMatchObject({ unreadCount: 0, updatedAt: 4 })
			const floor = rowsOf(sql, () => [updateChat(sql, chat, { unreadCount: -1 }, 5), updateChat(sql, chat, { unreadCount: 0 }, 5)])
			expect(floor.written).toBe(0)
			expect(getChat(sql, chat)?.updatedAt).toBe(4)
			expect(sql.all('SELECT typeof(unread_count) AS t FROM chats')).toEqual([{ t: 'integer' }])
		}))

	it('refuses a count that is not a whole number', () =>
		withStore((sql) => {
			const chat = ensureChat(sql, [PN], 1).row.id
			for (const count of [0.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => updateChat(sql, chat, { unreadCount: count }, 1)).toThrow(RangeError)
			expect(updateChat(sql, 42 as ChatId, { unreadCount: 1 }, 1)).toBeNull()
		}))
})

describe('findChats and getChats', () => {
	it('returns every chat any JID belongs to, newest activity first, the newer row first on a tie', () =>
		withStore((sql) => {
			const byLid = ensureChat(sql, ['24680135792468@lid'], 1).row.id
			const byPn = ensureChat(sql, ['15550001111@s.whatsapp.net'], 1).row.id // the same person under the other form: two rows, never merged
			const other = ensureChat(sql, ['15550002222@s.whatsapp.net'], 1).row.id
			updateChat(sql, byLid, { lastMessageAt: 5000 }, 1)
			updateChat(sql, byPn, { lastMessageAt: 5000 }, 1)
			updateChat(sql, other, { lastMessageAt: 9000 }, 1)
			expect(findChats(sql, ['24680135792468@lid', '15550001111@s.whatsapp.net', null, undefined]).map((row) => row.id)).toEqual([byPn, byLid])
			updateChat(sql, byLid, { lastMessageAt: 6000 }, 1)
			expect(findChats(sql, ['15550001111@s.whatsapp.net', '24680135792468@lid']).map((row) => row.id)).toEqual([byLid, byPn])
			expect(findChats(sql, ['15550009999@s.whatsapp.net'])).toEqual([])
			expect(findChats(sql, [])).toEqual([])
		}))

	it('gets the chats with the ids given and leaves out an id nothing has', () =>
		withStore((sql) => {
			const a = ensureChat(sql, ['15550001111@s.whatsapp.net'], 1).row.id
			const b = ensureChat(sql, ['15550002222@s.whatsapp.net'], 1).row.id
			expect(
				getChats(sql, [b, a, 9999 as ChatId])
					.map((row) => row.id)
					.sort((x, y) => x - y),
			).toEqual([a, b])
			expect(getChats(sql, [])).toEqual([])
		}))
})
