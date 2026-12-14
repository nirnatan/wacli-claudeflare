import { describe, expect, it } from 'vitest'
import { ensureChat, findChat } from '../../src/store/chats'
import { contactOfChat, fillContactJids, findContact, findContacts, getContact, listContacts, upsertContact } from '../../src/store/contacts'
import { contactCursor } from '../../src/store/ids'
import type { ContactId } from '../../src/store/types'
import { rowsOf, withStore } from './helpers'

const PN = '15550001111@s.whatsapp.net'
const LID = '24680135792468@lid'
const PN2 = '15550002222@s.whatsapp.net'
const LID2 = '97531246809753@lid'

describe('upsertContact', () => {
	it('creates a contact under whichever form it knows, in 3 rows', () =>
		withStore((sql) => {
			const byPn = rowsOf(sql, () => upsertContact(sql, { jids: [PN], pushName: 'Ann' }, 10))
			expect(byPn.written).toBe(3) // the row and its two unique indexes
			expect(byPn.value).toMatchObject({ created: true, split: false, row: { pn: PN, lid: null, pushName: 'Ann', savedName: null, verifiedName: null, updatedAt: 10 } })
			expect(upsertContact(sql, { jids: [LID] }, 10).row).toMatchObject({ lid: LID, pn: null })
		}))

	it('writes no rows when the same contact is upserted again', () =>
		withStore((sql) => {
			const input = { jids: [LID, PN], savedName: 'Ann', pushName: 'Ann P', verifiedName: null }
			upsertContact(sql, input, 10)
			const again = rowsOf(sql, () => [upsertContact(sql, input, 20), upsertContact(sql, { jids: [PN] }, 20), upsertContact(sql, { jids: [LID], pushName: 'Ann P' }, 20)])
			expect(again.written).toBe(0)
			expect(again.value.map((r) => [r.created, r.row.updatedAt])).toEqual([[false, 10], [false, 10], [false, 10]])
		}))

	it('finds a contact by LID or by phone number and fills the form it lacked', () =>
		withStore((sql) => {
			const first = upsertContact(sql, { jids: [PN], pushName: 'Ann' }, 1).row
			const filled = upsertContact(sql, { jids: [LID, PN] }, 2)
			expect(filled.row).toMatchObject({ id: first.id, lid: LID, pn: PN, pushName: 'Ann', updatedAt: 2 })
			const byLid = upsertContact(sql, { jids: [LID2] }, 3).row
			expect(upsertContact(sql, { jids: [LID2, PN2] }, 4).row).toMatchObject({ id: byLid.id, lid: LID2, pn: PN2 })
			expect(upsertContact(sql, { jids: [LID] }, 3).row.id).toBe(first.id)
			expect(findContact(sql, [LID])?.row.id).toBe(first.id)
			expect(findContact(sql, [PN])?.row.id).toBe(first.id)
			expect(findContact(sql, ['11112222333344@lid'])).toBeNull()
			expect(findContact(sql, [])).toBeNull()
		}))

	it('ignores a device suffix', () =>
		withStore((sql) => {
			const first = upsertContact(sql, { jids: ['15550001111:7@s.whatsapp.net'] }, 1).row
			expect(first.pn).toBe(PN)
			expect(upsertContact(sql, { jids: [PN] }, 2).row.id).toBe(first.id)
		}))

	it('never merges two contacts a mapping joins, and fills neither', () =>
		withStore((sql) => {
			const byPn = upsertContact(sql, { jids: [PN], pushName: 'by phone' }, 1).row
			const byLid = upsertContact(sql, { jids: [LID], pushName: 'by lid' }, 1).row
			const joined = upsertContact(sql, { jids: [LID, PN], pushName: 'updated' }, 2)
			expect(joined).toMatchObject({ split: true, created: false })
			expect(joined.row.id).toBe(byLid.id) // the first JID's row wins
			expect(upsertContact(sql, { jids: [PN, LID] }, 3).row.id).toBe(byPn.id)
			expect(sql.all('SELECT id, lid, pn, push_name FROM contacts ORDER BY id')).toEqual([
				{ id: byPn.id, lid: null, pn: PN, push_name: 'by phone' },
				{ id: byLid.id, lid: LID, pn: null, push_name: 'updated' },
			])
			expect(findContact(sql, [LID, PN])?.split).toBe(true)
		}))

	it('keeps a LID or phone number it already has', () =>
		withStore((sql) => {
			const first = upsertContact(sql, { jids: [LID, PN] }, 1).row
			expect(upsertContact(sql, { jids: [LID2, PN] }, 2).row).toMatchObject({ id: first.id, lid: LID, pn: PN })
			expect(upsertContact(sql, { jids: [LID, PN2] }, 3).row).toMatchObject({ id: first.id, lid: LID, pn: PN })
		}))

	it('sets a name given, leaves one left out, and clears one given as null', () =>
		withStore((sql) => {
			const id = upsertContact(sql, { jids: [PN], savedName: 'Ann', pushName: 'ann', verifiedName: 'Ann Inc' }, 1).row.id
			expect(upsertContact(sql, { jids: [PN], pushName: 'Annie' }, 2).row).toMatchObject({ savedName: 'Ann', pushName: 'Annie', verifiedName: 'Ann Inc', updatedAt: 2 })
			expect(upsertContact(sql, { jids: [PN], savedName: null, verifiedName: null }, 3).row).toMatchObject({ savedName: null, pushName: 'Annie', verifiedName: null })
			expect(getContact(sql, id)).toMatchObject({ pushName: 'Annie', updatedAt: 3 })
		}))

	it('needs a LID or a phone-number JID, and takes the first of each form', () =>
		withStore((sql) => {
			expect(() => upsertContact(sql, { jids: [] }, 1)).toThrow(RangeError)
			expect(() => upsertContact(sql, { jids: ['120363000000000001@g.us', 'status@broadcast'] }, 1)).toThrow('a contact needs a LID or a phone-number JID')
			expect(() => upsertContact(sql, { jids: [null, undefined, 'nonsense'] }, 1)).toThrow(RangeError)
			expect(upsertContact(sql, { jids: ['120363000000000001@g.us', PN2, PN] }, 1).row).toMatchObject({ lid: null, pn: PN2 }) // the first phone-number JID
			expect(getContact(sql, 99 as ContactId)).toBeNull()
		}))
})

describe('contactOfChat', () => {
	it('finds the contact of a one-to-one chat by whichever form each has', () =>
		withStore((sql) => {
			const contact = upsertContact(sql, { jids: [LID], pushName: 'Ann' }, 1).row
			expect(contactOfChat(sql, ensureChat(sql, [LID], 1).row)?.id).toBe(contact.id)
			expect(contactOfChat(sql, ensureChat(sql, [PN2, LID], 1).row)?.id).toBe(contact.id) // a chat first seen by phone number, with the LID as its alt
			const byPn = upsertContact(sql, { jids: [PN] }, 1).row
			expect(contactOfChat(sql, ensureChat(sql, [PN], 1).row)?.id).toBe(byPn.id)
		}))

	it('finds nothing for a chat with no contact, and nothing for a group', () =>
		withStore((sql) => {
			upsertContact(sql, { jids: [LID] }, 1)
			expect(contactOfChat(sql, ensureChat(sql, [PN2], 1).row)).toBeNull()
			expect(contactOfChat(sql, ensureChat(sql, ['120363000000000001@g.us', LID], 1).row)).toBeNull()
		}))
})

describe('fillContactJids', () => {
	it('fills the form a contact lacks, in 2 rows, keeps its names, and a repeat writes none', () =>
		withStore((sql) => {
			const contact = upsertContact(sql, { jids: [PN], pushName: 'Ann' }, 1).row
			const filled = rowsOf(sql, () => fillContactJids(sql, { lid: LID, pn: PN }, 5))
			expect(filled.value).toEqual({ row: { ...contact, lid: LID, updatedAt: 5 }, changed: true, split: false })
			expect(filled.written).toBe(2) // the row and its lid index entry
			const again = rowsOf(sql, () => fillContactJids(sql, { lid: LID, pn: PN }, 6))
			expect(again.value).toMatchObject({ changed: false, split: false })
			expect(again.written).toBe(0)
		}))

	it('never creates a row, and reports a mapping that joins two rows as a split and fills neither', () =>
		withStore((sql) => {
			expect(fillContactJids(sql, { lid: LID, pn: PN }, 1)).toBeNull()
			expect(sql.all('SELECT id FROM contacts')).toEqual([])
			const byPn = upsertContact(sql, { jids: [PN] }, 1).row
			const byLid = upsertContact(sql, { jids: [LID] }, 1).row
			const joined = rowsOf(sql, () => fillContactJids(sql, { lid: LID, pn: PN }, 2))
			expect(joined.value).toMatchObject({ changed: false, split: true, row: { id: byLid.id } })
			expect(joined.written).toBe(0)
			expect([getContact(sql, byPn.id)?.lid, getContact(sql, byLid.id)?.pn]).toEqual([null, null])
		}))
})

describe('the one identity rule', () => {
	it('lets the caller\'s first JID pick between two rows, for chats and contacts alike', () =>
		withStore((sql) => {
			const chatByPn = ensureChat(sql, [PN], 1).row
			const chatByLid = ensureChat(sql, [LID], 1).row
			const contactByPn = upsertContact(sql, { jids: [PN] }, 1).row
			const contactByLid = upsertContact(sql, { jids: [LID] }, 1).row
			expect([findChat(sql, [LID, PN])?.row.id, findContact(sql, [LID, PN])?.row.id]).toEqual([chatByLid.id, contactByLid.id])
			expect([findChat(sql, [PN, LID])?.row.id, findContact(sql, [PN, LID])?.row.id]).toEqual([chatByPn.id, contactByPn.id])
			expect(contactOfChat(sql, { jid: LID, altJid: PN, kind: 'dm' })?.id).toBe(contactByLid.id) // a chat's own jid comes first
		}))
})

describe('a search over two JIDs of one form', () => {
	it('matches the second LID or phone number as findChat does, and a new row still takes the first of each', () =>
		withStore((sql) => {
			const stored = upsertContact(sql, { jids: [LID2, PN2] }, 1).row
			const chat = ensureChat(sql, [LID2, PN2], 1).row
			for (const jids of [[LID, LID2], [PN, PN2], [LID, PN, LID2], [PN, LID, PN2]]) {
				expect(findContact(sql, jids)?.row.id).toBe(stored.id)
				expect(findChat(sql, jids)?.row.id).toBe(chat.id) // the two searches agree
			}
			expect(upsertContact(sql, { jids: [LID, LID2], pushName: 'Ann' }, 2)).toMatchObject({ created: false, row: { id: stored.id, lid: LID2, pn: PN2, pushName: 'Ann' } })
			expect(upsertContact(sql, { jids: [LID, PN], pushName: 'Bob' }, 3)).toMatchObject({ created: true, row: { lid: LID, pn: PN } })
			expect(sql.all('SELECT count(*) AS n FROM contacts')).toEqual([{ n: 2 }])
		}))

	it('reports a split when the two forms of one kind belong to two rows, the first JID deciding', () =>
		withStore((sql) => {
			const a = upsertContact(sql, { jids: [LID] }, 1).row
			const b = upsertContact(sql, { jids: [LID2] }, 1).row
			expect(findContact(sql, [LID2, LID])).toMatchObject({ split: true, row: { id: b.id } })
			expect(findContact(sql, [LID, LID2])).toMatchObject({ split: true, row: { id: a.id } })
		}))
})

describe('listContacts', () => {
	it('lists the oldest first and every contact once across pages, with more contacts than a page', () =>
		withStore((sql) => {
			const ids = Array.from({ length: 120 }, (_, i) => upsertContact(sql, { jids: [`${15550000000 + i}@s.whatsapp.net`] }, 1).row.id)
			const seen: ContactId[] = []
			let after: ContactId | null = null
			let pages = 0
			do {
				const page = listContacts(sql, { after, limit: 50 })
				seen.push(...page.items.map((c) => c.id))
				after = page.nextCursor === null ? null : contactCursor.decode(page.nextCursor)
				pages++
			} while (after !== null)
			expect(pages).toBe(3)
			expect(seen).toEqual(ids)
		}))

	it('has no next page after an exact multiple, and none for no contacts', () =>
		withStore((sql) => {
			expect(listContacts(sql, { after: null, limit: 2 })).toEqual({ items: [], nextCursor: null })
			upsertContact(sql, { jids: [PN] }, 1)
			upsertContact(sql, { jids: [PN2] }, 1)
			expect(listContacts(sql, { after: null, limit: 2 }).nextCursor).toBeNull()
			expect(listContacts(sql, { after: null, limit: 1 }).nextCursor).not.toBeNull()
		}))
})

describe('findContacts', () => {
	it('returns every contact any JID of either form belongs to, with one statement', () =>
		withStore((sql) => {
			const a = upsertContact(sql, { jids: [LID, PN], pushName: 'Ann' }, 1).row
			const b = upsertContact(sql, { jids: ['15550002222@s.whatsapp.net'], pushName: 'Bob' }, 1).row
			upsertContact(sql, { jids: ['15550003333@s.whatsapp.net'], pushName: 'Cy' }, 1)
			const found = rowsOf(sql, () => findContacts(sql, [LID, '15550002222@s.whatsapp.net', '15550009999@s.whatsapp.net', null, undefined, '120363000000000001@g.us']))
			expect(found.value.map((row) => row.id).sort((x, y) => x - y)).toEqual([a.id, b.id])
		}))

	it('reads nothing when no JID is a person', () =>
		withStore((sql) => {
			const none = rowsOf(sql, () => [findContacts(sql, []), findContacts(sql, [null, '120363000000000001@g.us', 'junk'])])
			expect(none.value).toEqual([[], []])
			expect(none.read).toBe(0)
		}))
})
