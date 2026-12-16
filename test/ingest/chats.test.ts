import { WAMessageAddressingMode } from 'baileys'
import type { GroupMetadata } from 'baileys'
import { describe, expect, it } from 'vitest'
import { findChat } from '../../src/store/chats'
import { ANN, ANN_LID, BOB, chat, GROUP, message, run, storeMappings, T0, upsert } from '../fixtures/events'
import { withStore } from '../store/helpers'

const row = (sql: Parameters<Parameters<typeof withStore>[0]>[0], jid = ANN) => findChat(sql, [jid])?.row

describe('chats.upsert', () => {
	it('creates the chat with the name, flags and unread count it carries, and finds it again by the other form', () =>
		withStore((sql) => {
			const result = run(sql, { 'chats.upsert': [chat({ id: ANN, lidJid: ANN_LID, name: 'Ann', unreadCount: 4, conversationTimestamp: T0, archived: true, pinned: 1_765_584_000, muteEndTime: 99 })] })
			expect(result).toMatchObject({ events: 1, failures: 0 })
			expect(row(sql)).toMatchObject({ jid: ANN, altJid: ANN_LID, kind: 'dm', name: 'Ann', unreadCount: 4, lastMessageAt: T0 * 1000, archived: true, pinnedAt: 1_765_584_000_000, mutedUntil: 99 })
			run(sql, { 'chats.upsert': [chat({ id: ANN_LID, unreadCount: 1, pinned: 0, muteEndTime: 0, archived: false })] })
			expect(row(sql)).toMatchObject({ unreadCount: 1, pinnedAt: null, mutedUntil: null, archived: false })
			expect(sql.all('SELECT count(*) AS n FROM chats')).toEqual([{ n: 1 }])
		}))

	it('skips the status broadcast and counts a chat with no id', () =>
		withStore((sql) => {
			const result = run(sql, { 'chats.upsert': [chat({ id: 'status@broadcast' }), chat({ id: '' })] })
			expect(result).toMatchObject({ skipped: 1, failures: 1, firstFailure: 'a chat has an id' })
		}))
})

describe('chats.update', () => {
	it('sets the name and flags of a chat that is stored, and raises its last message time', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'A', text: 'one' })))
			run(sql, { 'chats.update': [{ id: ANN, name: 'Ann B', archived: true, pinned: 1_765_584_000_123, muteEndTime: -1, conversationTimestamp: T0 + 100 }] })
			expect(row(sql)).toMatchObject({ name: 'Ann B', archived: true, pinnedAt: 1_765_584_000_123, mutedUntil: -1, lastMessageAt: (T0 + 100) * 1000 })
			run(sql, { 'chats.update': [{ id: ANN, pinned: null, muteEndTime: null, conversationTimestamp: T0 + 1 }] })
			expect(row(sql)).toMatchObject({ pinnedAt: null, mutedUntil: null, lastMessageAt: (T0 + 100) * 1000 }) // never lowered
		}))

	it('does not create a chat, and counts the update', () =>
		withStore((sql) => {
			const result = run(sql, { 'chats.update': [{ id: ANN, archived: true }, { id: 'status@broadcast', unreadCount: 1 }] })
			expect(result).toMatchObject({ unknownChats: 1, skipped: 1 })
			expect(row(sql)).toBeUndefined()
		}))

	it('ignores a positive count, which the messages ingest stores already gave, and a count of null', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'A', text: 'one' }), message({ id: 'B', at: 1, text: 'two' })))
			run(sql, { 'chats.update': [{ id: ANN, unreadCount: 1 }] })
			run(sql, { 'chats.update': [{ id: ANN, unreadCount: null }] })
			expect(row(sql)?.unreadCount).toBe(2)
		}))

	it('sets 0 for a chat read on the phone, even after the messages of the same map, and at least 1 for a chat marked unread', () =>
		withStore((sql) => {
			run(sql, { ...upsert(message({ id: 'A', text: 'one' }), message({ id: 'B', at: 1, text: 'two' })), 'chats.update': [{ id: ANN, unreadCount: 0 }] })
			expect(row(sql)?.unreadCount).toBe(0)
			run(sql, upsert(message({ id: 'C', at: 2, text: 'three' })))
			run(sql, { 'chats.update': [{ id: ANN, unreadCount: -1 }] })
			expect(row(sql)?.unreadCount).toBe(1)
			run(sql, { 'chats.update': [{ id: ANN, unreadCount: -1 }, { id: ANN, unreadCount: -1 }] })
			expect(row(sql)?.unreadCount).toBe(1)
			run(sql, { ...upsert(message({ id: 'D', at: 3, text: 'four' })), 'chats.update': [{ id: ANN, unreadCount: -1 }] })
			expect(row(sql)?.unreadCount).toBe(2)
		}))

	it('finds the chat by its other form, through the mapping Baileys stored', () =>
		withStore(async (sql) => {
			run(sql, upsert(message({ id: 'A', text: 'one' })))
			await storeMappings(sql, { lid: ANN_LID, pn: ANN })
			run(sql, { 'chats.update': [{ id: ANN_LID, name: 'by LID' }] })
			expect(row(sql)?.name).toBe('by LID')
		}))
})

describe('groups', () => {
	const metadata = (over: Partial<GroupMetadata> = {}): GroupMetadata => ({
		id: GROUP,
		subject: 'Family',
		desc: 'all of us',
		owner: ANN,
		addressingMode: WAMessageAddressingMode.PN,
		participants: [{ id: ANN, admin: 'superadmin' }, { id: BOB_LID_ID, phoneNumber: BOB, isAdmin: true }, { id: '15550003333@s.whatsapp.net', lid: '55566677788899@lid' }],
		...over,
	})
	const BOB_LID_ID = '97531246809753@lid'

	it('creates the group chat with its subject and a description of it, once per change', () =>
		withStore((sql) => {
			run(sql, { 'groups.upsert': [metadata()] })
			expect(row(sql, GROUP)).toMatchObject({
				kind: 'group',
				name: 'Family',
				groupMeta: {
					subject: 'Family',
					description: 'all of us',
					owner: ANN,
					addressingMode: 'pn',
					participants: [
						{ jid: ANN, altJid: null, admin: 'superadmin' },
						{ jid: BOB_LID_ID, altJid: BOB, admin: 'admin' },
						{ jid: '15550003333@s.whatsapp.net', altJid: '55566677788899@lid', admin: null },
					],
				},
			})
			expect(run(sql, { 'groups.upsert': [metadata()] }).rowsWritten).toBe(0)
		}))

	it('refuses an id that is not a group', () =>
		withStore((sql) => {
			expect(run(sql, { 'groups.upsert': [metadata({ id: ANN })] })).toMatchObject({ failures: 1, firstFailure: 'a group id ends in @g.us' })
		}))

	it('merges an update into the stored description, and sets only the name when there is none', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'G', chat: GROUP, participant: BOB, text: 'hello' })))
			run(sql, { 'groups.update': [{ id: GROUP, subject: 'Family 2' }] })
			expect(row(sql, GROUP)).toMatchObject({ name: 'Family 2', groupMeta: null })
			run(sql, { 'groups.upsert': [metadata()] })
			run(sql, { 'groups.update': [{ id: GROUP, subject: 'Family 3', desc: 'new', ownerPn: BOB, announce: true, participants: [{ id: ANN }] }, { id: GROUP, addressingMode: WAMessageAddressingMode.LID }] })
			expect(row(sql, GROUP)).toMatchObject({ name: 'Family 3', groupMeta: { subject: 'Family 3', description: 'new', owner: BOB, addressingMode: 'lid', participants: [{ jid: ANN, admin: null }] } })
			expect(run(sql, { 'groups.update': [{ id: '120363999999999999@g.us', subject: 'Nobody' }] }).unknownChats).toBe(1)
		}))

	it('stores a whole group, as a fetch of every group emits it, for a chat with no name and no description, and a second time writes nothing', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'G', chat: GROUP, participant: BOB, text: 'hello' })))
			expect(row(sql, GROUP)).toMatchObject({ name: null, groupMeta: null })
			const whole = [metadata(), metadata({ id: '120363999999999999@g.us', subject: 'Not stored' })]
			const first = run(sql, { 'groups.update': whole })
			expect(row(sql, GROUP)).toMatchObject({ name: 'Family', groupMeta: { subject: 'Family', description: 'all of us', owner: ANN, participants: [{ jid: ANN, admin: 'superadmin' }, { jid: BOB_LID_ID, altJid: BOB, admin: 'admin' }, { jid: '15550003333@s.whatsapp.net', altJid: '55566677788899@lid', admin: null }] } })
			expect(first).toMatchObject({ events: 2, unknownChats: 1, failures: 0 }) // a group the store has no chat for is not created
			expect(findChat(sql, ['120363999999999999@g.us'])).toBeNull()
			expect(run(sql, { 'groups.update': whole }).rowsWritten).toBe(0)
			run(sql, { 'groups.update': [metadata({ participants: [{ id: ANN, admin: 'superadmin' }], desc: undefined })] })
			expect(row(sql, GROUP)?.groupMeta).toMatchObject({ description: null, participants: [{ jid: ANN }] }) // the answer is the whole group, so what it leaves out is gone
		}))

	it('sets only the name from an update that carries the subject without the members, as a notification does', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'G', chat: GROUP, participant: BOB, text: 'hello' })))
			run(sql, { 'groups.update': [{ id: GROUP, subject: 'Renamed', desc: 'x' }, { id: GROUP, participants: [{ id: ANN }] }] })
			expect(row(sql, GROUP)).toMatchObject({ name: 'Renamed', groupMeta: null })
			run(sql, { 'groups.update': [metadata()] })
			run(sql, { 'groups.update': [{ id: GROUP, participants: [{ id: BOB }] }] }) // members without a subject replace the members and keep the rest
			expect(row(sql, GROUP)).toMatchObject({ name: 'Family', groupMeta: { subject: 'Family', description: 'all of us', participants: [{ jid: BOB }] } })
		}))

	it('applies participant changes to the stored description, and drops one for a group it has no description of', () =>
		withStore((sql) => {
			const change = (action: 'add' | 'remove' | 'promote' | 'demote' | 'modify', ...ids: string[]) => ({ 'group-participants.update': { id: GROUP, author: ANN, participants: ids.map((id) => ({ id })), action } })
			expect(run(sql, change('add', BOB)).unknownChats).toBe(1)
			run(sql, upsert(message({ id: 'G', chat: GROUP, participant: BOB, text: 'hello' })))
			expect(run(sql, change('add', BOB)).skipped).toBe(1) // a chat with no description
			run(sql, { 'groups.upsert': [metadata({ participants: [{ id: ANN }] })] })
			const jids = () => row(sql, GROUP)?.groupMeta?.participants.map((p) => [p.jid, p.admin])
			run(sql, change('add', BOB, ANN))
			expect(jids()).toEqual([[BOB, null], [ANN, null]]) // a member added twice is one member
			run(sql, change('promote', BOB))
			expect(jids()).toEqual([[BOB, 'admin'], [ANN, null]])
			run(sql, change('demote', BOB))
			run(sql, change('remove', ANN))
			expect(jids()).toEqual([[BOB, null]])
			expect(run(sql, change('modify', BOB)).skipped).toBe(1)
		}))

	it('folds two changes of one map into one group update', () =>
		withStore((sql) => {
			run(sql, { 'groups.upsert': [metadata({ participants: [] })] })
			const result = run(sql, { 'groups.update': [{ id: GROUP, subject: 'Renamed' }], 'group-participants.update': { id: GROUP, author: ANN, participants: [{ id: BOB }], action: 'add' } })
			expect(row(sql, GROUP)?.groupMeta).toMatchObject({ subject: 'Renamed', participants: [{ jid: BOB }] })
			expect(result.rowsWritten).toBe(1 + 0) // one UPDATE of one unindexed row
		}))
})
