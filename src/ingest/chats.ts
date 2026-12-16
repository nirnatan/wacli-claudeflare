import { isJidGroup, isJidStatusBroadcast, jidNormalizedUser } from 'baileys'
import type { Chat, ChatUpdate, GroupMetadata, GroupParticipant, ParticipantAction } from 'baileys'
import { numberOf, waTimestampMs } from '../store/ids'
import { deleteChat } from '../store/messages'
import type { ChatRow, GroupMeta } from '../store/types'
import type { Item, Outcome } from './run'

const jidsOf = (item: Item, chat: Chat | ChatUpdate): string[] => {
	const own = [chat.id, chat.pnJid, chat.lidJid].filter((jid): jid is string => typeof jid === 'string' && jid !== '')
	return [...own, ...own.flatMap((jid) => item.run.otherForm(jidNormalizedUser(jid)))]
}

const MS_FROM = 1e11 // a time of at least this, as seconds, is past the year 5000; a time below it, as milliseconds, is before March 1973

/** A pin time in milliseconds. History's is in seconds (a `uint32` cannot hold milliseconds) and app state's in milliseconds, so what is below `MS_FROM` is converted. */
const pinnedMs = (pinned: number | null): number | null => (pinned ? (pinned < MS_FROM ? pinned * 1000 : pinned) : null)

/** Folds the fields a chat carries into the chat's pending update. `absolute` is a history chat or an upsert, whose count of unread messages is the true one; an update's is not (see PLAN.md, "Ingest"). */
const fold = (item: Item, row: ChatRow, chat: Chat | ChatUpdate, absolute: boolean): Outcome => {
	if (numberOf(chat.conversationTimestamp) > 0) item.touch(row, waTimestampMs(chat.conversationTimestamp, item.now))
	const unread = chat.unreadCount
	item.change(row, (pending) => {
		const { patch } = pending
		if (chat.name) patch.name = chat.name
		if (typeof chat.archived === 'boolean') patch.archived = chat.archived
		if (chat.pinned !== undefined) patch.pinnedAt = pinnedMs(chat.pinned) // 0 and null: not pinned
		if (chat.muteEndTime !== undefined) patch.mutedUntil = numberOf(chat.muteEndTime) || null // WhatsApp's own number, as it sends it; its unit is not verified
		if (unread === -1) pending.atLeast = Math.max(pending.atLeast, 1) // marked unread on the phone
		else if (typeof unread === 'number' && (absolute ? unread >= 0 : unread === 0)) Object.assign(pending, { set: unread, add: 0, atLeast: absolute ? pending.atLeast : 0 }) // a 0 in an update is the end state: Baileys delivers one only when nothing positive came before it
	})
	return 'done'
}

const chatId = (chat: { id?: string | null }): string => {
	if (!chat.id) throw new RangeError('a chat has an id')
	return chat.id
}

/** `chats.upsert` and the chats of a history set: the chat is created when missing. */
export const upsertChat = (item: Item, chat: Chat): Outcome => (isJidStatusBroadcast(chatId(chat)) ? 'skipped' : fold(item, item.ensure(jidsOf(item, chat)), chat, true))

/** `chats.update`: an update of a chat that is not stored is dropped, not created. */
export const updateChatFields = (item: Item, chat: ChatUpdate): Outcome => {
	if (isJidStatusBroadcast(chatId(chat))) return 'skipped'
	const row = item.find(jidsOf(item, chat))
	return row === null ? 'unknownChat' : fold(item, row, chat, false)
}

export const removeChat = (item: Item, id: string): Outcome => {
	const row = item.find([id, ...item.run.otherForm(jidNormalizedUser(id))])
	if (row === null) return 'skipped' // already gone: a repeat of the same event
	deleteChat(item.sql, row.id) // a pending update of the chat finds no row at the flush, and writes nothing
	return 'done'
}

const adminOf = (p: GroupParticipant): GroupMeta['participants'][number]['admin'] => p.admin ?? (p.isSuperAdmin ? 'superadmin' : p.isAdmin ? 'admin' : null)

const participantOf = (p: GroupParticipant): GroupMeta['participants'][number] => ({ jid: jidNormalizedUser(p.id), altJid: (p.id.endsWith('@lid') ? p.phoneNumber : p.lid) ?? null, admin: adminOf(p) })

const metaOf = (group: GroupMetadata): GroupMeta => ({
	subject: group.subject,
	description: group.desc ?? null,
	owner: group.owner ?? group.ownerPn ?? null,
	addressingMode: group.addressingMode ?? null,
	participants: group.participants.map(participantOf),
})

const currentMeta = (item: Item, row: ChatRow): GroupMeta | null => item.run.committed(row)?.patch.groupMeta ?? row.groupMeta

export const upsertGroup = (item: Item, group: GroupMetadata): Outcome => {
	if (!isJidGroup(group.id)) throw new RangeError('a group id ends in @g.us')
	const meta = metaOf(group)
	item.change(item.ensure([group.id]), ({ patch }) => Object.assign(patch, { name: group.subject, groupMeta: meta }))
	return 'done'
}

/** A `groups.update` with the subject and the participants is the whole group, as the sync's group query emits it. */
const isWhole = (group: Partial<GroupMetadata>): group is GroupMetadata => group.id !== undefined && group.subject !== undefined && group.participants !== undefined // rests on Baileys sending member changes as `group-participants.update`: a subject notification never carries participants

const merged = (group: Partial<GroupMetadata>, meta: GroupMeta): GroupMeta => ({
	subject: group.subject ?? meta.subject,
	description: group.desc ?? meta.description,
	owner: group.owner ?? group.ownerPn ?? meta.owner,
	addressingMode: group.addressingMode ?? meta.addressingMode,
	participants: group.participants ? group.participants.map(participantOf) : meta.participants,
})

/** Without stored details a partial update sets only the name, since half the details would claim no participants. An unknown chat is not created. */
export const updateGroup = (item: Item, group: Partial<GroupMetadata>): Outcome => {
	const row = item.find([chatId(group)])
	if (row === null) return 'unknownChat'
	const stored = currentMeta(item, row)
	const next = isWhole(group) ? metaOf(group) : stored && merged(group, stored)
	item.change(row, ({ patch }) => {
		if (group.subject) patch.name = group.subject
		if (next) patch.groupMeta = next
	})
	return 'done'
}

export const changeParticipants = (item: Item, { id, participants, action }: { id: string; participants: GroupParticipant[]; action: ParticipantAction }): Outcome => {
	const row = item.find([id])
	if (row === null) return 'unknownChat'
	const meta = currentMeta(item, row)
	if (meta === null || action === 'modify') return 'skipped'
	const changed = participants.map(participantOf)
	const jids = new Set(changed.map((p) => p.jid))
	const kept = meta.participants.filter((p) => !jids.has(p.jid))
	const next = action === 'add' ? [...kept, ...changed] : action === 'remove' ? kept : meta.participants.map((p) => (jids.has(p.jid) ? { ...p, admin: action === 'promote' ? ('admin' as const) : null } : p))
	item.change(row, ({ patch }) => {
		patch.groupMeta = { ...meta, participants: next }
	})
	return 'done'
}
