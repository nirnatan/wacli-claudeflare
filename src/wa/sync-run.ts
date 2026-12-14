/** How long WhatsApp and Baileys must be silent before a sync is done, and how long a sync may take at most. PLAN.md, "When a sync is done"; guesses until PR 7a's live checks. */
export interface SyncTiming {
	quietMs: number // no map and no buffering for this long, after the queue was sent
	deadlineMs: number // from the start of the run
	pollMs: number // how often to write what Baileys holds and look at `isBuffering()`, which has no event
}

export const SYNC_TIMING: SyncTiming = { quietMs: 2_000, deadlineMs: 60_000, pollMs: 250 }

/**
 * Where an open run is: `draining` while WhatsApp still sends the offline queue, `settling` once it has (`receivedPendingNotifications`) while Baileys
 * still processes it, ten stanzas at a time until the socket closes.
 */
export type OpenPhase = 'draining' | 'settling'

/** What stops a run from the inside. The ways it fails from the outside (a close, a revoke, a logout) are not decisions of the run. */
export type RunStop = 'drained' | 'deadline' | 'budget'

export interface Signals {
	now: number
	startedAt: number
	activityAt: number // the last map, the last time Baileys was seen buffering, or the flag: whichever is latest
	buffering: boolean // `ev.isBuffering()`: while Baileys buffers no map arrives, so silence is not idleness
	budgetSpent: boolean
}

export type Verdict = { done: false; recheckAt: number } | { done: true; stop: RunStop }

/**
 * The done rule. A run is done when the budget is spent; or when the flag has arrived, Baileys is not buffering, and nothing has happened for `quietMs`;
 * or when `deadlineMs` have passed since it started. Otherwise it says when to look again, one poll later. It needs no timer of its own: the caller sets one for `recheckAt`.
 */
export function judge(phase: OpenPhase, { now, startedAt, activityAt, buffering, budgetSpent }: Signals, timing: SyncTiming): Verdict {
	if (budgetSpent) return { done: true, stop: 'budget' }
	const deadline = startedAt + timing.deadlineMs
	if (phase === 'settling' && !buffering && now >= activityAt + timing.quietMs) return { done: true, stop: 'drained' }
	if (now >= deadline) return { done: true, stop: 'deadline' }
	return { done: false, recheckAt: Math.min(deadline, now + timing.pollMs) } // every tick also writes what Baileys holds
}
