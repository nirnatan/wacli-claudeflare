import { isJidGroup, isJidStatusBroadcast, jidNormalizedUser } from 'baileys'
import type { Chat, ChatUpdate, GroupMetadata, GroupParticipant, ParticipantAction } from 'baileys'
import { numberOf, waTimestampMs } from '../store/ids'
import { deleteChat } from '../store/messages'
import type { ChatRow, GroupMeta } from '../store/types'
import type { Run } from './run'

const jidsOf = (run: Run, chat: Chat | ChatUpdate): string[] => {
	const own = [chat.id, chat.pnJid, chat.lidJid].filter((jid): jid is string => typeof jid === 'string' && jid !== '')
	return [...own, ...own.flatMap((jid) => run.otherForm(jidNormalizedUser(jid)))]
}

/** Folds the fields a chat carries into the chat's pending update. `absolute` is a history chat or an upsert, whose count of unread messages is the true one; an update's is not (see PLAN.md, "Ingest"). */
const fold = (run: Run, row: ChatRow, chat: Chat | ChatUpdate, absolute: boolean): void => {
	const pending = run.pending(row.id)
	const { patch } = pending
	if (chat.name) patch.name = chat.name
	if (typeof chat.archived === 'boolean') patch.archived = chat.archived
	if (chat.pinned !== undefined) patch.pinnedAt = chat.pinned || null // 0 and null: not pinned
	if (chat.muteEndTime !== undefined) patch.mutedUntil = numberOf(chat.muteEndTime) || null // WhatsApp's own number, as it sends it; its unit is not verified
	if (numberOf(chat.conversationTimestamp) > 0) run.touch(row.id, waTimestampMs(chat.conversationTimestamp, run.now))
	const unread = chat.unreadCount
	if (unread === -1) pending.atLeast = Math.max(pending.atLeast, 1) // marked unread on the phone
	else if (typeof unread === 'number' && (absolute ? unread >= 0 : unread === 0)) {
		Object.assign(pending, { set: unread, add: 0, atLeast: absolute ? pending.atLeast : 0 }) // a 0 in an update is the end state: Baileys delivers one only when nothing positive came before it
	}
}

/** `chats.upsert` and the chats of a history set: the chat is created when missing. */
export const upsertChat = (run: Run, chat: Chat): void => {
	if (!chat.id) throw new RangeError('a chat has an id')
	if (isJidStatusBroadcast(chat.id)) return run.skip()
	fold(run, run.ensure(jidsOf(run, chat)), chat, true)
}

/** `chats.update`: an update of a chat that is not stored is dropped, not created. */
export const updateChatFields = (run: Run, chat: ChatUpdate): void => {
	if (!chat.id) throw new RangeError('a chat has an id')
	if (isJidStatusBroadcast(chat.id)) return run.skip()
	const row = run.find(jidsOf(run, chat))
	if (row === null) run.result.unknownChats++
	else fold(run, row, chat, false)
}

export const removeChat = (run: Run, id: string): void => {
	const row = run.find([id, ...run.otherForm(jidNormalizedUser(id))])
	if (row === null) return run.skip() // already gone: a repeat of the same event
	deleteChat(run.sql, row.id) // a pending update of the chat finds no row at the flush, and writes nothing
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

const currentMeta = (run: Run, row: ChatRow): GroupMeta | null => run.pending(row.id).patch.groupMeta ?? row.groupMeta

export const upsertGroup = (run: Run, group: GroupMetadata): void => {
	if (!isJidGroup(group.id)) throw new RangeError('a group id ends in @g.us')
	const row = run.ensure([group.id])
	const { patch } = run.pending(row.id)
	patch.name = group.subject
	patch.groupMeta = metaOf(group)
}

/** `groups.update` carries only what changed. Without a stored description of the group it sets only the name, since a half description would claim no participants. */
export const updateGroup = (run: Run, group: Partial<GroupMetadata>): void => {
	if (!group.id) throw new RangeError('a group has an id')
	const row = run.find([group.id])
	if (row === null) {
		run.result.unknownChats++
		return
	}
	const { patch } = run.pending(row.id)
	if (group.subject) patch.name = group.subject
	const meta = currentMeta(run, row)
	if (meta === null) return
	patch.groupMeta = {
		subject: group.subject ?? meta.subject,
		description: group.desc ?? meta.description,
		owner: group.owner ?? group.ownerPn ?? meta.owner,
		addressingMode: group.addressingMode ?? meta.addressingMode,
		participants: group.participants ? group.participants.map(participantOf) : meta.participants,
	}
}

export const changeParticipants = (run: Run, { id, participants, action }: { id: string; participants: GroupParticipant[]; action: ParticipantAction }): void => {
	const row = run.find([id])
	if (row === null) {
		run.result.unknownChats++
		return
	}
	const meta = currentMeta(run, row)
	if (meta === null || action === 'modify') return run.skip()
	const changed = participants.map(participantOf)
	const jids = new Set(changed.map((p) => p.jid))
	const kept = meta.participants.filter((p) => !jids.has(p.jid))
	const next = action === 'add' ? [...kept, ...changed] : action === 'remove' ? kept : meta.participants.map((p) => (jids.has(p.jid) ? { ...p, admin: action === 'promote' ? ('admin' as const) : null } : p))
	run.pending(row.id).patch.groupMeta = { ...meta, participants: next }
}
