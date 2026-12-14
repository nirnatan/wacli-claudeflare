import { describe, expect, it } from 'vitest'
import { ensureChat } from '../../src/store/chats'
import { contactOfChat, findContact, getContact, listContacts, upsertContact } from '../../src/store/contacts'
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
			const byPn = rowsOf(sql, () => upsertContact(sql, { pn: PN, pushName: 'Ann' }, 10))
			expect(byPn.written).toBe(3) // the row and its two unique indexes
			expect(byPn.value).toMatchObject({ created: true, split: false, row: { pn: PN, lid: null, pushName: 'Ann', savedName: null, verifiedName: null, updatedAt: 10 } })
			expect(upsertContact(sql, { lid: LID }, 10).row).toMatchObject({ lid: LID, pn: null })
		}))

	it('writes no rows when the same contact is upserted again', () =>
		withStore((sql) => {
			const input = { lid: LID, pn: PN, savedName: 'Ann', pushName: 'Ann P', verifiedName: null }
			upsertContact(sql, input, 10)
			const again = rowsOf(sql, () => [upsertContact(sql, input, 20), upsertContact(sql, { pn: PN }, 20), upsertContact(sql, { lid: LID, pushName: 'Ann P' }, 20)])
			expect(again.written).toBe(0)
			expect(again.value.map((r) => [r.created, r.row.updatedAt])).toEqual([[false, 10], [false, 10], [false, 10]])
		}))

	it('finds a contact by LID or by phone number and fills the form it lacked', () =>
		withStore((sql) => {
			const first = upsertContact(sql, { pn: PN, pushName: 'Ann' }, 1).row
			const filled = upsertContact(sql, { lid: LID, pn: PN }, 2)
			expect(filled.row).toMatchObject({ id: first.id, lid: LID, pn: PN, pushName: 'Ann', updatedAt: 2 })
			const byLid = upsertContact(sql, { lid: LID2 }, 3).row
			expect(upsertContact(sql, { lid: LID2, pn: PN2 }, 4).row).toMatchObject({ id: byLid.id, lid: LID2, pn: PN2 })
			expect(upsertContact(sql, { lid: LID }, 3).row.id).toBe(first.id)
			expect(findContact(sql, { lid: LID })?.row.id).toBe(first.id)
			expect(findContact(sql, { pn: PN })?.row.id).toBe(first.id)
			expect(findContact(sql, { lid: '11112222333344@lid' })).toBeNull()
			expect(findContact(sql, {})).toBeNull()
		}))

	it('ignores a device suffix', () =>
		withStore((sql) => {
			const first = upsertContact(sql, { pn: '15550001111:7@s.whatsapp.net' }, 1).row
			expect(first.pn).toBe(PN)
			expect(upsertContact(sql, { pn: PN }, 2).row.id).toBe(first.id)
		}))

	it('never merges two contacts a mapping joins, and fills neither', () =>
		withStore((sql) => {
			const byPn = upsertContact(sql, { pn: PN, pushName: 'by phone' }, 1).row
			const byLid = upsertContact(sql, { lid: LID, pushName: 'by lid' }, 1).row
			const joined = upsertContact(sql, { lid: LID, pn: PN, pushName: 'updated' }, 2)
			expect(joined).toMatchObject({ split: true, created: false })
			expect(joined.row.id).toBe(byPn.id) // the phone number's row comes first
			expect(sql.all('SELECT id, lid, pn, push_name FROM contacts ORDER BY id')).toEqual([
				{ id: byPn.id, lid: null, pn: PN, push_name: 'updated' },
				{ id: byLid.id, lid: LID, pn: null, push_name: 'by lid' },
			])
			expect(findContact(sql, { lid: LID, pn: PN })?.split).toBe(true)
		}))

	it('keeps a LID or phone number it already has', () =>
		withStore((sql) => {
			const first = upsertContact(sql, { lid: LID, pn: PN }, 1).row
			expect(upsertContact(sql, { lid: LID2, pn: PN }, 2).row).toMatchObject({ id: first.id, lid: LID, pn: PN })
			expect(upsertContact(sql, { lid: LID, pn: PN2 }, 3).row).toMatchObject({ id: first.id, lid: LID, pn: PN })
		}))

	it('sets a name given, leaves one left out, and clears one given as null', () =>
		withStore((sql) => {
			const id = upsertContact(sql, { pn: PN, savedName: 'Ann', pushName: 'ann', verifiedName: 'Ann Inc' }, 1).row.id
			expect(upsertContact(sql, { pn: PN, pushName: 'Annie' }, 2).row).toMatchObject({ savedName: 'Ann', pushName: 'Annie', verifiedName: 'Ann Inc', updatedAt: 2 })
			expect(upsertContact(sql, { pn: PN, savedName: null, verifiedName: null }, 3).row).toMatchObject({ savedName: null, pushName: 'Annie', verifiedName: null })
			expect(getContact(sql, id)).toMatchObject({ pushName: 'Annie', updatedAt: 3 })
		}))

	it('takes a form of the wrong kind for no form at all', () =>
		withStore((sql) => {
			expect(() => upsertContact(sql, {}, 1)).toThrow(RangeError)
			expect(() => upsertContact(sql, { lid: PN, pn: LID }, 1)).toThrow('a contact needs a LID or a phone-number JID')
			expect(() => upsertContact(sql, { lid: null, pn: 'nonsense' }, 1)).toThrow(RangeError)
			expect(upsertContact(sql, { lid: PN, pn: PN2 }, 1).row).toMatchObject({ lid: null, pn: PN2 })
			expect(getContact(sql, 99 as ContactId)).toBeNull()
		}))
})

describe('contactOfChat', () => {
	it('finds the contact of a one-to-one chat by whichever form each has', () =>
		withStore((sql) => {
			const contact = upsertContact(sql, { lid: LID, pushName: 'Ann' }, 1).row
			expect(contactOfChat(sql, ensureChat(sql, [LID], 1).row)?.id).toBe(contact.id)
			expect(contactOfChat(sql, ensureChat(sql, [PN2, LID], 1).row)?.id).toBe(contact.id) // a chat first seen by phone number, with the LID as its alt
			const byPn = upsertContact(sql, { pn: PN }, 1).row
			expect(contactOfChat(sql, ensureChat(sql, [PN], 1).row)?.id).toBe(byPn.id)
		}))

	it('finds nothing for a chat with no contact, and nothing for a group', () =>
		withStore((sql) => {
			upsertContact(sql, { lid: LID }, 1)
			expect(contactOfChat(sql, ensureChat(sql, [PN2], 1).row)).toBeNull()
			expect(contactOfChat(sql, ensureChat(sql, ['120363000000000001@g.us', LID], 1).row)).toBeNull()
		}))
})

describe('listContacts', () => {
	it('lists the oldest first and every contact once across pages, with more contacts than a page', () =>
		withStore((sql) => {
			const ids = Array.from({ length: 120 }, (_, i) => upsertContact(sql, { pn: `${15550000000 + i}@s.whatsapp.net` }, 1).row.id)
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
			upsertContact(sql, { pn: PN }, 1)
			upsertContact(sql, { pn: PN2 }, 1)
			expect(listContacts(sql, { after: null, limit: 2 }).nextCursor).toBeNull()
			expect(listContacts(sql, { after: null, limit: 1 }).nextCursor).not.toBeNull()
		}))
})
