import type { Sql } from '../db/sql'

/** When the owner sleeps: wall-clock minutes of the day in `zone`. Quiet is from `sleepMinute` up to, not including, `wakeMinute`; a later sleep than wake wraps midnight. */
export interface QuietHours {
	readonly sleepMinute: number
	readonly wakeMinute: number
	readonly zone: string // canonical IANA name
}

const DAY_MINUTES = 1_440
const QUARTER_MS = 15 * 60_000 // every zone changes its offset on a quarter hour

const clocks = new Map<string, Intl.DateTimeFormat>()

/** Throws a `RangeError` for a name that is no time zone. */
function clockOf(zone: string): Intl.DateTimeFormat {
	let clock = clocks.get(zone)
	if (!clock) {
		clock = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
		clocks.set(zone, clock)
	}
	return clock
}

/** The canonical spelling of a time zone, or null. */
export function zoneOf(name: string): string | null {
	try {
		return new Intl.DateTimeFormat('en-GB', { timeZone: name }).resolvedOptions().timeZone
	} catch {
		return null
	}
}

function wallMinute(zone: string, at: number): number {
	const parts = clockOf(zone).formatToParts(at)
	const part = (type: 'hour' | 'minute'): number => Number(parts.find((p) => p.type === type)?.value)
	return part('hour') * 60 + part('minute')
}

const inWindow = ({ sleepMinute, wakeMinute }: QuietHours, minute: number): boolean =>
	sleepMinute < wakeMinute ? minute >= sleepMinute && minute < wakeMinute : minute >= sleepMinute || minute < wakeMinute

export const isQuiet = (quiet: QuietHours | null, at: number): boolean => quiet !== null && inWindow(quiet, wallMinute(quiet.zone, at))

/**
 * `at` itself when it is outside the quiet hours, else the first instant after it that is. It walks the wall clock to the wake time and looks again at
 * every quarter hour, where a zone's offset can change: a wake time that a spring-forward day skips ends the night at the jump, and one that an
 * autumn day repeats ends it at its first pass, then holds again while the repeated hour reads as night.
 */
export function awakeAt(quiet: QuietHours | null, at: number): number {
	if (quiet === null) return at
	let t = at
	for (;;) {
		const minute = wallMinute(quiet.zone, t)
		if (!inWindow(quiet, minute)) return t
		const toWake = (quiet.wakeMinute - minute + DAY_MINUTES) % DAY_MINUTES
		t = Math.min(Math.floor(t / 60_000 + toWake) * 60_000, (Math.floor(t / QUARTER_MS) + 1) * QUARTER_MS)
	}
}

const isMinuteOfDay = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < DAY_MINUTES

const sameHours = (a: QuietHours | null, b: QuietHours | null): boolean => a?.sleepMinute === b?.sleepMinute && a?.wakeMinute === b?.wakeMinute && a?.zone === b?.zone

/** The owner's quiet hours, one row in the account's database, set from the account page. No row means none. Memory holds the answer, so the schedule reads no row. */
export class QuietHoursStore {
	readonly #sql: Sql
	#value: QuietHours | null

	constructor(sql: Sql) {
		this.#sql = sql
		sql.run(`CREATE TABLE IF NOT EXISTS quiet_hours (id INTEGER PRIMARY KEY CHECK (id = 1), sleep_minute INTEGER NOT NULL CHECK (sleep_minute BETWEEN 0 AND ${DAY_MINUTES - 1}), wake_minute INTEGER NOT NULL CHECK (wake_minute BETWEEN 0 AND ${DAY_MINUTES - 1} AND wake_minute <> sleep_minute), zone TEXT NOT NULL, changed_at INTEGER NOT NULL)`)
		const row = sql.all<{ sleep_minute: number; wake_minute: number; zone: string }>('SELECT sleep_minute, wake_minute, zone FROM quiet_hours WHERE id = 1')[0]
		const zone = row && zoneOf(row.zone)
		this.#value = row && zone && isMinuteOfDay(row.sleep_minute) && isMinuteOfDay(row.wake_minute) && row.sleep_minute !== row.wake_minute ? { sleepMinute: row.sleep_minute, wakeMinute: row.wake_minute, zone } : null // a damaged row cannot stop the schedule
	}

	get value(): QuietHours | null {
		return this.#value
	}

	/** True when the choice changed. At most one row written, and none when it is already in force. */
	set(next: QuietHours | null, now: number): boolean {
		if (sameHours(this.#value, next)) return false
		if (next === null) this.#sql.run('DELETE FROM quiet_hours WHERE id = 1')
		else this.#sql.run('INSERT INTO quiet_hours (id, sleep_minute, wake_minute, zone, changed_at) VALUES (1, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET sleep_minute = excluded.sleep_minute, wake_minute = excluded.wake_minute, zone = excluded.zone, changed_at = excluded.changed_at', next.sleepMinute, next.wakeMinute, next.zone, now)
		this.#value = next
		return true
	}
}
