// Ports of the small helpers in wacli's types.go and search.go. Keep them byte-for-byte equal in behaviour.

// Go's strings.TrimSpace trims unicode.IsSpace; JS String.trim also trims U+FEFF and not U+0085, so spell it out.
const GO_SPACE = '\\t\\n\\v\\f\\r \\u0085\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000'
const LEADING = new RegExp(`^[${GO_SPACE}]+`)
const TRAILING = new RegExp(`[${GO_SPACE}]+$`)

export const trimSpace = (s: string): string => s.replace(LEADING, '').replace(TRAILING, '')

/** Go's nullString: trims, and empty becomes NULL. */
export const nullString = (s: string): string | null => {
	const t = trimSpace(s)
	return t === '' ? null : t
}

/** Go's nullStringIfEmpty: no trimming, empty becomes NULL. */
export const nullStringIfEmpty = (s: string): string | null => (s === '' ? null : s)

/** Go's unix(): the zero time (null here) is 0. */
export const unixOf = (t: Date | null): number => (t === null ? 0 : Math.floor(t.getTime() / 1000))

/** Go's fromUnix(): seconds <= 0 is the zero time (null here). */
export const fromUnix = (sec: number): Date | null => (sec <= 0 ? null : new Date(sec * 1000))

export const boolToInt = (b: boolean): number => (b ? 1 : 0)

/** Go's escapeLIKE: escapes the backslash, % and _. */
export const escapeLike = (s: string): string => s.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')

export const likeContains = (s: string): string => `%${escapeLike(s)}%`

/** Go's time.AddDate(0, 0, -days) on a UTC time, in whole seconds. */
export const daysAgoUnix = (now: Date, days: number): number => Math.floor((now.getTime() - days * 86_400_000) / 1000)

/** Go's t.Unix() without unix()'s zero guard: the zero time (null here) is year 1, not 0. */
export const goTimeUnix = (t: Date | null): number => (t === null ? -62135596800 : Math.floor(t.getTime() / 1000))

/** Go's strings.Fields: splits on runs of unicode.IsSpace. */
export const fields = (s: string): string[] => s.split(new RegExp(`[${GO_SPACE}]+`)).filter((f) => f !== '')

/** Go's strings.ToLower where it differs from JS for ASCII results: Go maps U+0130 to a plain i. */
export const goToLower = (s: string): string => s.replaceAll('İ', 'i').toLowerCase()

const hex4 = (c: string): string => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`

/** A string as Go's encoding/json writes it: HTML characters and U+2028/U+2029 are escaped too. */
export const goJsonString = (s: string): string => JSON.stringify(s).replace(/[<>&\u2028\u2029]/g, hex4)

/** Go's json.Marshal of a []string. */
export const goJsonStrings = (values: readonly string[]): string => `[${values.map(goJsonString).join(',')}]`

const QUOTE_ESCAPES: Record<string, string> = { '\x07': '\\a', '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\v': '\\v', '\\': '\\\\', '"': '\\"' }

/** Go's %q for a string of printable text and ASCII control characters. */
export const goQuote = (s: string): string =>
	`"${[...s] // oxlint-disable-line typescript/no-misused-spread -- code points on purpose: Go's %q ranges over runes
		.map((c) => {
			const escaped = QUOTE_ESCAPES[c]
			if (escaped !== undefined) return escaped
			const code = c.charCodeAt(0)
			if (code < 0x20 || code === 0x7f) return `\\x${code.toString(16).padStart(2, '0')}`
			return c
		})
		.join('')}"`

export const requireChat = (chatJIDArg: string): string => {
	const chatJID = trimSpace(chatJIDArg)
	if (chatJID === '') throw new Error('chat JID is required')
	return chatJID
}

export const requireIds = (chatJIDArg: string, msgIDArg: string): { chatJID: string; msgID: string } => {
	const chatJID = requireChat(chatJIDArg)
	const msgID = trimSpace(msgIDArg)
	if (msgID === '') throw new Error('message ID is required')
	return { chatJID, msgID }
}

export const requirePositiveDays = (days: number): void => {
	if (days <= 0) throw new Error('days must be positive')
}

/** A params struct with every omitted field set to Go's zero value. An explicit undefined counts as omitted. */
export const withZero = <T extends object>(zero: T, p: Partial<T>): T => {
	const out = { ...zero }
	for (const key of Object.keys(p) as (keyof T)[]) {
		const value = p[key]
		if (value !== undefined) out[key] = value
	}
	return out
}
