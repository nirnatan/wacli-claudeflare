import type { Sql } from '../db/sql'
import { CHAT_KINDS, MESSAGE_KINDS } from './types'

const oneOf = (values: readonly string[]): string => values.map((value) => `'${value}'`).join(', ')

/** Every statement is `IF NOT EXISTS`, so running them on each start writes no rows once the tables exist. PLAN.md, "The store", is the design. */
const STATEMENTS = [
	`CREATE TABLE IF NOT EXISTS chats (
		id INTEGER PRIMARY KEY,
		jid TEXT NOT NULL UNIQUE,
		alt_jid TEXT UNIQUE,
		kind TEXT NOT NULL CHECK (kind IN (${oneOf(CHAT_KINDS)})),
		name TEXT,
		last_message_at INTEGER NOT NULL DEFAULT 0,
		unread_count INTEGER NOT NULL DEFAULT 0,
		archived INTEGER NOT NULL DEFAULT 0,
		pinned_at INTEGER,
		muted_until INTEGER,
		group_meta TEXT,
		updated_at INTEGER NOT NULL
	)`,
	'CREATE INDEX IF NOT EXISTS chats_recent ON chats (last_message_at, id)',
	`CREATE TABLE IF NOT EXISTS messages (
		id INTEGER PRIMARY KEY,
		chat_id INTEGER NOT NULL,
		wa_id TEXT NOT NULL,
		from_me INTEGER NOT NULL,
		sender_jid TEXT,
		ts INTEGER NOT NULL,
		kind TEXT NOT NULL CHECK (kind IN (${oneOf(MESSAGE_KINDS)})),
		text TEXT,
		quoted_wa_id TEXT,
		media_mime TEXT,
		media_size INTEGER,
		media_name TEXT,
		status INTEGER,
		reactions TEXT,
		edited_at INTEGER,
		revoked_at INTEGER,
		source TEXT NOT NULL CHECK (source IN ('live', 'history')),
		raw BLOB,
		UNIQUE (chat_id, wa_id)
	)`,
	'CREATE INDEX IF NOT EXISTS messages_chat ON messages (chat_id)',
	`CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
		text, chat_id, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2'
	)`, // chat_id is indexed as a word, so a search in one chat reads only that chat's matches; contentless, so an entry is deleted by rowid alone
	`CREATE TABLE IF NOT EXISTS contacts (
		id INTEGER PRIMARY KEY,
		lid TEXT UNIQUE,
		pn TEXT UNIQUE,
		saved_name TEXT,
		push_name TEXT,
		verified_name TEXT,
		updated_at INTEGER NOT NULL
	)`,
]

export const ensureStoreSchema = (sql: Sql): void => {
	for (const statement of STATEMENTS) sql.run(statement)
}
