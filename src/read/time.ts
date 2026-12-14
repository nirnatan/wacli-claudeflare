import type { IsoTime } from './types'

const MAX_DATE_MS = 8.64e15 // the farthest a Date reaches either side of 1970; toISOString throws beyond it

/** A stored time as the views write it. Ingest cuts every message time to the receive time plus an hour, so it is always a date. */
export const isoTime = (ms: number): IsoTime => new Date(ms).toISOString()

/** Null for no time, and for a value no date can hold, such as a reaction time a sender made up, so one bad value cannot fail the page. */
export const isoTimeOrNull = (ms: number | null): IsoTime | null => (ms !== null && Math.abs(ms) <= MAX_DATE_MS ? isoTime(ms) : null)
