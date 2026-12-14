import type { Sql } from '../db/sql'
import { describeError } from '../wa/errors'
import { changeParticipants, removeChat, updateChatFields, updateGroup, upsertChat, upsertGroup } from './chats'
import { applyMapping, upsertContactItem } from './contacts'
import { deleteMessage, react, receipt, storeHistory, storeMessage, updateMessage } from './messages'
import { Run } from './run'
import type { Item, Outcome } from './run'
import { emptyResult } from './types'
import type { IngestEvents, IngestOptions, IngestResult } from './types'

const one = <T>(value: T | null | undefined): T[] => (value === undefined || value === null ? [] : [value])

/** The map's events, each item in its own savepoint, in the order that writes a message before its updates and a chat before its changes. */
const write = (run: Run, map: IngestEvents): void => {
	const each = <T>(items: () => Iterable<T> | undefined, body: (item: Item, value: T) => Outcome): void =>
		run.guard(() => {
			for (const value of items() ?? []) run.item((item) => body(item, value))
		}) // reading an event runs in the guard too, so a malformed one costs itself, not the events after it
	const history = () => map['messaging-history.set']
	each(() => one(map['lid-mapping.update']), applyMapping)
	each(() => history()?.lidPnMappings, applyMapping)
	each(() => history()?.contacts, upsertContactItem)
	each(() => history()?.chats, upsertChat)
	run.guard(() => storeHistory(run, history()?.messages ?? []))
	each(() => map['contacts.upsert'], upsertContactItem)
	each(() => map['contacts.update'], upsertContactItem)
	each(() => map['chats.upsert'], upsertChat)
	each(() => map['groups.upsert'], upsertGroup)
	each(() => map['messages.upsert']?.messages, (item, message) => storeMessage(item, message, 'live'))
	each(() => map['messages.update'], updateMessage)
	each(() => map['messages.reaction'], react)
	each(() => map['message-receipt.update'], receipt)
	each(() => {
		const deletes = map['messages.delete']
		return deletes && 'keys' in deletes ? deletes.keys : one(deletes?.jid)
	}, deleteMessage)
	each(() => map['groups.update'], updateGroup)
	each(() => one(map['group-participants.update']), changeParticipants)
	each(() => map['chats.update'], updateChatFields)
	each(() => map['chats.delete'], removeChat)
	run.flush()
}

/**
 * Writes one map from `ev.process` to the store in one transaction, and says what it did. It never throws: every item runs alone, and one that
 * fails is counted and rolled back with everything it changed. The same map written again writes no rows (PLAN.md, "Ingest").
 */
export const ingest = (sql: Sql, events: IngestEvents, options: IngestOptions): IngestResult => {
	let run: Run | null = null
	try {
		const current = new Run(sql, options)
		run = current
		sql.transaction(() => write(current, typeof events === 'object' && events !== null ? events : {}))
		return current.finish()
	} catch (err) {
		return { ...emptyResult(), failures: 1, firstFailure: describeError(err), rowsWritten: run?.rowsSpent() ?? 0 } // only a throw outside every item's guard reaches here, and it rolled the whole map back
	}
}
