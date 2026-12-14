import type { Sql } from '../db/sql'
import { waTimestampMs } from '../store/ids'
import { changeParticipants, removeChat, updateChatFields, updateGroup, upsertChat, upsertGroup } from './chats'
import { applyMapping, upsertContactItem } from './contacts'
import { deleteAll, deleteKey, react, receipt, storeMessage, updateMessage } from './messages'
import { Run } from './run'
import type { IngestEvents, IngestOptions, IngestResult } from './types'

/**
 * Writes one map from `ev.process` to the store in one transaction, and says what it did. It never throws: every item runs alone, and one that
 * fails is counted and skipped. The work is ordered so that a message is written before an edit, a revoke, a status or a reaction that names it,
 * and a chat before the updates of its unread count, name and the like; the same map written again writes no rows (PLAN.md, "Ingest").
 */
export const ingest = (sql: Sql, events: IngestEvents, options: IngestOptions): IngestResult => {
	const run = new Run(sql, options)
	const map: IngestEvents = typeof events === 'object' && events !== null ? events : {} // a handler is typed to get a map, but a failure here would lose the rest of the sync
	const event = (body: () => void): void => run.guard(body) // a malformed event costs itself, not the events after it
	const each = <T>(items: readonly T[] | undefined, body: (item: T) => void): void =>
		event(() => {
			for (const item of items ?? []) run.item(() => body(item))
		})
	sql.transaction(() => {
		const mapping = map['lid-mapping.update']
		if (mapping) event(() => run.item(() => applyMapping(run, mapping)))
		event(() => {
			const set = map['messaging-history.set']
			if (!set) return
			each(set.lidPnMappings, (m) => applyMapping(run, m))
			each(set.contacts, (c) => upsertContactItem(run, c))
			each(set.chats, (c) => upsertChat(run, c))
			const newestFirst = [...(set.messages ?? [])].sort((a, b) => waTimestampMs(b?.messageTimestamp, run.now) - waTimestampMs(a?.messageTimestamp, run.now))
			for (const message of newestFirst) {
				if (!run.historyOpen()) run.result.historySkipped++
				else
					run.item(() => {
						if (storeMessage(run, message, 'history')) run.result.historyStored++
					})
			}
		})
		each(map['contacts.upsert'], (c) => upsertContactItem(run, c))
		each(map['contacts.update'], (c) => upsertContactItem(run, c))
		each(map['chats.upsert'], (c) => upsertChat(run, c))
		each(map['groups.upsert'], (g) => upsertGroup(run, g))
		each(map['messages.upsert']?.messages, (m) => storeMessage(run, m, 'live'))
		each(map['messages.update'], (u) => updateMessage(run, u))
		each(map['messages.reaction'], (r) => react(run, r))
		each(map['message-receipt.update'], (r) => receipt(run, r))
		event(() => {
			const deletes = map['messages.delete']
			if (deletes && 'keys' in deletes) each(deletes.keys, (key) => deleteKey(run, key))
			else if (deletes) run.item(() => deleteAll(run, deletes.jid))
		})
		each(map['groups.update'], (g) => updateGroup(run, g))
		const participants = map['group-participants.update']
		if (participants) event(() => run.item(() => changeParticipants(run, participants)))
		each(map['chats.update'], (c) => updateChatFields(run, c))
		each(map['chats.delete'], (id) => removeChat(run, id))
		run.flush()
	})
	run.result.splitChats = run.splitChats.size
	run.result.splitContacts = run.splitContacts.size
	run.result.rowsWritten = run.rowsSpent()
	return run.result
}
