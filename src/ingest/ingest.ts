import type { Sql } from '../db/sql'
import type { IngestEvents, IngestOptions, IngestResult } from './types'

export const emptyResult = (): IngestResult => ({
	events: 0,
	messagesStored: 0,
	historyStored: 0,
	historySkipped: 0,
	historyStopped: null,
	skipped: 0,
	unmatchedUpdates: 0,
	unknownChats: 0,
	splitChats: 0,
	splitContacts: 0,
	failures: 0,
	firstFailure: null,
	newestMessageAt: null,
	rowsWritten: 0,
})

/** Writes one map from `ev.process` to the store, in one transaction. Never throws: an item that fails is counted and skipped. */
export const ingest = (_sql: Sql, _events: IngestEvents, _options: IngestOptions): IngestResult => emptyResult() // the mapping follows
