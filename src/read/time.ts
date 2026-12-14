import type { IsoTime } from './types'

const MAX_DATE_MS = 8.64e15 // the farthest a Date reaches either side of 1970; toISOString throws beyond it

/** A stored time as the views write it. Ingest cuts every message time to the receive time plus an hour, so it is always a date. */
export const isoTime = (ms: number): IsoTime => new Date(ms).toISOString()

/** Null for no time, and for a value no date can hold, such as a reaction time a sender made up, so one bad value cannot fail the page. */
export const isoTimeOrNull = (ms: number | null): IsoTime | null => (ms !== null && Math.abs(ms) <= MAX_DATE_MS ? isoTime(ms) : null)

/** The one spelling a caller may give a time in: the form the views write, UTC with a `Z`, with or without the milliseconds. It has no offset and no `+`, so a URL needs no escape for it, and its digit runs are at most 4 long. */
export const ISO_TIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,3})?Z$/
