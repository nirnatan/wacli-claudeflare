import { describe, expect, it } from 'vitest'
import { findChat } from '../../src/store/chats'
import { findContact } from '../../src/store/contacts'
import { ANN, ANN_LID, BOB, BOB_LID, contact, message, run, upsert } from '../fixtures/events'
import { withStore } from '../store/helpers'

const named = (sql: Parameters<Parameters<typeof withStore>[0]>[0], jid: string) => findContact(sql, [jid])?.row

describe('contacts', () => {
	it('stores the names a contact carries, found by either form, and an unchanged one writes nothing', () =>
		withStore((sql) => {
			const map = { 'contacts.upsert': [contact({ id: ANN_LID, phoneNumber: ANN, name: 'Ann Saved', notify: 'Ann', verifiedName: 'Ann Ltd' })] }
			expect(run(sql, map)).toMatchObject({ events: 1, failures: 0 })
			expect(named(sql, ANN)).toMatchObject({ lid: ANN_LID, pn: ANN, savedName: 'Ann Saved', pushName: 'Ann', verifiedName: 'Ann Ltd' })
			expect(run(sql, map).rowsWritten).toBe(0)
			run(sql, { 'contacts.update': [{ id: ANN, notify: 'Annie' }] })
			expect(named(sql, ANN_LID)).toMatchObject({ pushName: 'Annie', savedName: 'Ann Saved' })
		}))

	it('writes a push name only when it changed, and 1 row when it did', () =>
		withStore((sql) => {
			run(sql, { 'contacts.update': [{ id: ANN, notify: 'Ann' }] })
			expect(run(sql, { 'contacts.update': [{ id: ANN, notify: 'Ann' }] }).rowsWritten).toBe(0)
			expect(run(sql, { 'contacts.update': [{ id: ANN, notify: 'Annie' }] }).rowsWritten).toBe(1)
		}))

	it('skips a contact with nothing to store: a group, a picture change, or no name', () =>
		withStore((sql) => {
			const result = run(sql, { 'contacts.update': [{ id: '120363000000000001@g.us', notify: 'a group' }, { id: ANN, imgUrl: 'changed' }, { id: ANN, notify: '' }] })
			expect(result).toMatchObject({ skipped: 3, failures: 0 })
			expect(named(sql, ANN)).toBeUndefined()
		}))

	it('counts a split once when its JIDs match two contacts', () =>
		withStore((sql) => {
			run(sql, { 'contacts.update': [{ id: ANN, notify: 'by phone' }, { id: ANN_LID, notify: 'by LID' }] })
			expect(run(sql, { 'contacts.update': [{ id: ANN_LID, phoneNumber: ANN, notify: 'both' }] })).toMatchObject({ splitContacts: 1 })
			expect(named(sql, ANN_LID)?.pushName).toBe('both')
		}))

	it('teaches the call the pair, so a message that follows finds the chat by either form', () =>
		withStore((sql) => {
			run(sql, { 'contacts.upsert': [contact({ id: ANN_LID, phoneNumber: ANN, notify: 'Ann' })], ...upsert(message({ id: 'A', chat: ANN_LID, text: 'by LID' })) })
			expect(findChat(sql, [ANN_LID])?.row).toMatchObject({ jid: ANN_LID, altJid: ANN })
		}))
})

describe('lid-mapping.update', () => {
	it('fills the other form on the chat and the contact that have either, in the rows the store counts, and a repeat writes none', () =>
		withStore((sql) => {
			run(sql, { ...upsert(message({ id: 'A', chat: ANN_LID, text: 'by LID' })), 'contacts.update': [{ id: ANN_LID, notify: 'Ann' }] })
			const filled = run(sql, { 'lid-mapping.update': { lid: ANN_LID, pn: ANN } })
			expect(filled.rowsWritten).toBe(2 + 2) // the chat's alt_jid and its index, the contact's pn and its index
			expect(findChat(sql, [ANN])?.row.jid).toBe(ANN_LID)
			expect(named(sql, ANN)).toMatchObject({ lid: ANN_LID, pn: ANN })
			expect(run(sql, { 'lid-mapping.update': { lid: ANN_LID, pn: ANN } }).rowsWritten).toBe(0)
		}))

	it('creates nothing for a pair it knows nothing of, skips a pair that is not a LID and a phone number, and counts a split', () =>
		withStore((sql) => {
			expect(run(sql, { 'lid-mapping.update': { lid: BOB_LID, pn: BOB } }).rowsWritten).toBe(0)
			expect(sql.all('SELECT (SELECT count(*) FROM chats) AS c, (SELECT count(*) FROM contacts) AS k')).toEqual([{ c: 0, k: 0 }])
			expect(run(sql, { 'lid-mapping.update': { lid: BOB, pn: BOB_LID } }).skipped).toBe(1)
			run(sql, { ...upsert(message({ id: 'A', chat: BOB, text: 'by phone' }), message({ id: 'B', chat: BOB_LID, text: 'by LID' })), 'contacts.update': [{ id: BOB, notify: 'Bob' }, { id: BOB_LID, notify: 'Bob' }] })
			expect(run(sql, { 'lid-mapping.update': { lid: BOB_LID, pn: BOB } })).toMatchObject({ splitChats: 1, splitContacts: 1, rowsWritten: 0 })
		}))
})
