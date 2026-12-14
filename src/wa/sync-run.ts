/** How long WhatsApp and Baileys must be silent before a sync is done, and how long a sync may take at most. PLAN.md, "When a sync is done". */
export interface SyncTiming {
	quietMs: number // no map and no buffering for this long, after the queue was sent
	quietWithoutFlagMs: number // the same for a run the flag has not reached: WhatsApp may still be sending, so it waits longer
	deadlineMs: number // from the start of the run
	groupQueryMs: number // how long a run waits for the answer to its group query before it carries on without it
	pollMs: number // how often to write what Baileys holds and look at `isBuffering()`, which has no event
}

export const SYNC_TIMING: SyncTiming = { quietMs: 2_000, quietWithoutFlagMs: 5_000, deadlineMs: 60_000, groupQueryMs: 10_000, pollMs: 250 }

/**
 * Where an open run is: `draining` until WhatsApp says it has sent the offline queue, `settling` once it has (`receivedPendingNotifications`) while
 * Baileys still processes it, ten stanzas at a time until the socket closes. A run the flag never reaches ends in `draining`, by the quiet rule.
 */
export type OpenPhase = 'draining' | 'settling'

/**
 * What stops a run from the inside: `drained` is quiet after the flag, `quiet` a longer quiet with no flag. The ways it fails from the outside (a close,
 * a revoke, a logout) are not decisions of the run.
 */
export type RunStop = 'drained' | 'quiet' | 'deadline' | 'budget'

export interface Signals {
	now: number
	startedAt: number
	activityAt: number // the open, the last map, the last time Baileys was seen buffering, or the flag: whichever is latest
	buffering: boolean // `ev.isBuffering()`: while Baileys buffers no map arrives, so silence is not idleness
	queryPending: boolean // the group query is in flight: its answer arrives as a map, but a query that has not answered is neither a map nor buffering
	budgetSpent: boolean
}

export type Verdict = { done: false; recheckAt: number } | { done: true; stop: RunStop }

/**
 * The done rule. A run is done when the budget is spent; or when Baileys is not buffering, no group query is in flight and nothing has happened for `quietMs` after the flag, or for
 * `quietWithoutFlagMs` without it; or when `deadlineMs` have passed since it started. Otherwise it says when to look again, one poll later. It needs
 * no timer of its own: the caller sets one for `recheckAt`.
 */
export function judge(phase: OpenPhase, { now, startedAt, activityAt, buffering, queryPending, budgetSpent }: Signals, timing: SyncTiming): Verdict {
	if (budgetSpent) return { done: true, stop: 'budget' }
	const deadline = startedAt + timing.deadlineMs
	const flagged = phase === 'settling'
	if (!buffering && !queryPending && now >= activityAt + (flagged ? timing.quietMs : timing.quietWithoutFlagMs)) return { done: true, stop: flagged ? 'drained' : 'quiet' }
	if (now >= deadline) return { done: true, stop: 'deadline' }
	return { done: false, recheckAt: Math.min(deadline, now + timing.pollMs) } // every tick also writes what Baileys holds
}
