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
