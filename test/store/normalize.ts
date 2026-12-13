// The differential runner's normalization rules. This list is the whole of it; add to it only after reading the
// Go code and confirming the two values mean the same thing.
//
//  1. Keys: the oracle emits Go field names and TypeScript uses tsName of each (ChatJID -> chatJID, JID -> jid).
//  2. Time: Go time.Time arrives as RFC3339 text and TypeScript has Date | null. Go's zero time
//     (0001-01-01T00:00:00Z) equals null; every other time is compared as whole-second UTC text.
//  3. Slices: a Go nil slice (null) equals an empty array, so empty arrays collapse to null on both sides.
//  4. Bytes: Go []byte arrives as base64 text; Uint8Array is encoded the same way.
//  5. Maps: a TypeScript Map equals a Go map, compared as an object.
//  6. Arguments, the other way: object keys become tsName of the key (Go's decoder matches field names
//     case-insensitively, so scenarios may use Go's name or the TypeScript one); RFC3339 strings in scenario args
//     become Date (zero time becomes null), and the keys mediaKey, fileSHA256 and fileEncSHA256 hold base64 that
//     becomes a Uint8Array. Scenario text must never be a bare RFC3339 timestamp.
//  7. Tables: retrieval_state.store_id is random per store; the oracle masks it in its dump and the masks below do the same to the port's.
//  8. Wall-clock columns: see WALL_CLOCK_COLUMNS. In those columns a golden value within a day of the oracle's
//     generatedAt, and a TypeScript value within five minutes of Date.now(), both become <now>. Zero and null are
//     untouched and every other value is compared exactly, so an explicit timestamp still has to match.

/** The oracle's pinned clock (WACLI_FIXTURE_NOW), 2026-01-01T00:00:00Z in Unix seconds. */
export const ORACLE_NOW_SECONDS = 1767225600

/** Every table's rows, keyed by table name. */
export type TableDump = Record<string, Record<string, unknown>[]>

const ZERO_TIME = '0001-01-01T00:00:00Z'
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/
const BYTE_KEYS = new Set(['mediaKey', 'fileSHA256', 'fileEncSHA256'])

/** A Go field name as a TypeScript property: a leading initialism lowercases as a unit (JID -> jid, JIDType -> jidType), otherwise the first letter does (ChatJID -> chatJID). */
export function tsName(goName: string): string {
	const capitals = /^[A-Z]+/.exec(goName)?.[0].length ?? 0
	const head = capitals === goName.length || capitals <= 1 ? Math.max(capitals, 1) : capitals - 1 // in JIDType the T starts the next word
	return goName.slice(0, head).toLowerCase() + goName.slice(head)
}

export const toBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')

const fromBase64 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'base64'))

const wholeSecondsUTC = (d: Date): string => d.toISOString().replace(/\.\d+Z$/, 'Z')

/** Canonical form of what the oracle returned. */
export function canonGo(value: unknown): unknown {
	if (typeof value === 'string' && RFC3339.test(value)) {
		if (value === ZERO_TIME) return null
		return wholeSecondsUTC(new Date(value))
	}
	if (Array.isArray(value)) return value.length === 0 ? null : value.map(canonGo)
	if (value !== null && typeof value === 'object') {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [tsName(k), canonGo(v)]))
	}
	return value
}

/** Canonical form of what the TypeScript port returned. */
export function canonTs(value: unknown): unknown {
	if (value instanceof Date) return wholeSecondsUTC(value)
	if (value instanceof Uint8Array) return toBase64(value)
	if (value instanceof Map) return canonTs(Object.fromEntries(value))
	if (Array.isArray(value)) return value.length === 0 ? null : value.map(canonTs)
	if (value !== null && typeof value === 'object') {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, canonTs(v)]))
	}
	return value
}

/** Scenario arguments are Go JSON; this turns them into what the ported functions take. */
export function reviveArg(value: unknown, key = ''): unknown {
	if (typeof value === 'string') {
		if (BYTE_KEYS.has(key)) return fromBase64(value)
		if (RFC3339.test(value)) return value === ZERO_TIME ? null : new Date(value)
		return value
	}
	if (Array.isArray(value)) return value.map((v) => reviveArg(v, key))
	if (value !== null && typeof value === 'object') {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [tsName(k), reviveArg(v, tsName(k))]))
	}
	return value
}

/** Columns SQLite stamps with strftime('%s','now'): equal by class, never by value. A column joins this list only after reading the SQL that stamps it. */
export const WALL_CLOCK_COLUMNS: Record<string, readonly string[]> = {
	message_changes: ['recorded_at'], // triggers retrieval_messages_insert, retrieval_messages_update, retrieval_messages_delete
	message_arrivals: ['recorded_at'], // trigger message_arrival_record
	messages: ['edited_ts'], // sqlc query UpdateMessageText
	message_edit_history: ['replaced_at', 'version_at'], // trigger message_edit_history_capture copies new.edited_ts and max(old.ts, old.content_ts, old.edited_ts)
}

const DAY_SECONDS = 86_400
const FIVE_MINUTES_SECONDS = 300

const maskValue = (table: string, column: string, v: unknown, isNow: (value: number) => boolean): unknown => {
	if (table === 'retrieval_state' && column === 'store_id') return '<store_id>'
	return WALL_CLOCK_COLUMNS[table]?.includes(column) && typeof v === 'number' && v !== 0 && isNow(v) ? '<now>' : v
}

const maskTables = (tables: TableDump, isNow: (value: number) => boolean): TableDump =>
	Object.fromEntries(
		Object.entries(tables).map(([table, rows]) => [
			table,
			rows.map((row) => Object.fromEntries(Object.entries(row).map(([c, v]) => [c, maskValue(table, c, v, isNow)]))),
		]),
	)

export const maskGoldenWallClock = (tables: TableDump, generatedAt: number): TableDump => maskTables(tables, (v) => Math.abs(v - generatedAt) <= DAY_SECONDS)

export const maskTsWallClock = (tables: TableDump): TableDump => maskTables(tables, (v) => Math.abs(v - Date.now() / 1000) <= FIVE_MINUTES_SECONDS)
