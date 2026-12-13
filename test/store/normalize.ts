// The differential runner's normalization rules. This list is the whole of it; add to it only after reading the
// Go code and confirming the two values mean the same thing.
//
//  1. Keys: the oracle emits Go field names; TypeScript lowercases the first letter (ChatJID -> chatJID).
//  2. Time: Go time.Time arrives as RFC3339 text and TypeScript has Date | null. Go's zero time
//     (0001-01-01T00:00:00Z) equals null; every other time is compared as whole-second UTC text.
//  3. Slices: a Go nil slice (null) equals an empty array, so empty arrays collapse to null on both sides.
//  4. Bytes: Go []byte arrives as base64 text; Uint8Array is encoded the same way.
//  5. Maps: a TypeScript Map equals a Go map, compared as an object.
//  6. Arguments, the other way: RFC3339 strings in scenario args become Date (zero time becomes null), and the
//     keys mediaKey, fileSHA256 and fileEncSHA256 hold base64 that becomes a Uint8Array. Scenario text must never
//     be a bare RFC3339 timestamp.
//  7. Tables: retrieval_state.store_id is random per store and is masked as <store_id> in both table dumps.

const ZERO_TIME = '0001-01-01T00:00:00Z'
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/
const BYTE_KEYS = new Set(['mediaKey', 'fileSHA256', 'fileEncSHA256'])

const lowerFirst = (s: string): string => s.charAt(0).toLowerCase() + s.slice(1)

const toBase64 = (bytes: Uint8Array): string => {
	let s = ''
	for (const b of bytes) s += String.fromCharCode(b)
	return btoa(s)
}

const fromBase64 = (text: string): Uint8Array => Uint8Array.from(atob(text), (c) => c.charCodeAt(0))

const wholeSecondsUTC = (d: Date): string => d.toISOString().replace(/\.\d+Z$/, 'Z')

/** Canonical form of what the oracle returned. */
export function canonGo(value: unknown): unknown {
	if (typeof value === 'string' && RFC3339.test(value)) {
		if (value === ZERO_TIME) return null
		return wholeSecondsUTC(new Date(value))
	}
	if (Array.isArray(value)) return value.length === 0 ? null : value.map(canonGo)
	if (value !== null && typeof value === 'object') {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [lowerFirst(k), canonGo(v)]))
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
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, reviveArg(v, k)]))
	}
	return value
}
