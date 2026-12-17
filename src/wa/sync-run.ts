/** How long WhatsApp and Baileys must be silent before a sync is done, and how long a sync may take at most. PLAN.md, "When a sync is done". */
export interface SyncTiming {
	quietMs: number // no map and no buffering for this long, after the queue was sent
	quietWithoutFlagMs: number // the same for a run the flag has not reached: WhatsApp may still be sending, so it waits longer
	deadlineMs: number // from the start of the run
	firstDeadlineMs: number // the first sync after pairing: above Baileys' 120 s pause timer for the history, which downloads and decodes before it emits
	historyHoldMs: number // how long a run waits for the set of a history notification Baileys has acknowledged: it downloads the chunk with no timeout of its own (`getHttpStream` in `Utils/messages-media.js` passes none), so the bound is ours: half the ordinary deadline, so a lost chunk does not hold a run to it
	pollMs: number // how often to write what Baileys holds and look at `isBuffering()`, which has no event
	commandCooldownMs: number // a command this soon after a command's run that ended `ok` is held: an agent, or a prompt injected into it, cannot loop the socket and the day's rows
}

export const SYNC_TIMING: SyncTiming = { quietMs: 2_000, quietWithoutFlagMs: 5_000, deadlineMs: 60_000, firstDeadlineMs: 300_000, historyHoldMs: 30_000, pollMs: 250, commandCooldownMs: 120_000 }

/**
 * Where an open run is: `draining` until WhatsApp says it has sent the offline queue, `settling` once it has (`receivedPendingNotifications`) while
 * Baileys still processes it, ten stanzas at a time until the socket closes. A run the flag never reaches ends in `draining`, by the quiet rule.
 */
export type OpenPhase = 'draining' | 'settling'

/**
 * What stops a run from the inside: `drained` is quiet after the flag, `quiet` a longer quiet with no flag. The ways it fails from the outside (a close,
 * a revoke, a logout) are not decisions of the run.
 */
export type RunStop = 'drained' | 'quiet' | 'deadline' | 'budget' | 'reads'

/**
 * Bounded work an open run waits for, whose end is neither a map nor buffering: the group query, the app-state sync a cut first sync still owes, or a
 * history chunk between its notification and its set. Held from `startedAt` for at most `boundMs`.
 */
export interface Hold {
	readonly name: 'groups' | 'appState' | 'history'
	readonly startedAt: number
	readonly boundMs: number
}

export interface Signals {
	now: number
	startedAt: number
	activityAt: number // the open, the last map, the last time Baileys was seen buffering, or the flag: whichever is latest
	buffering: boolean // `ev.isBuffering()`: while Baileys buffers no map arrives, so silence is not idleness
	holds: readonly Hold[]
	awaitingHistory: boolean // the first sync has not yet seen RECENT's end and the account-sync counter: until then, silence is not the end
	budgetSpent: boolean
	readsSpent: boolean // the run read past `RUN_READS_LIMIT`
}

export type Verdict = { done: false; recheckAt: number } | { done: true; stop: RunStop }

/**
 * The done rule. A run is done when the budget is spent or it read past its bound; or when Baileys is not buffering, no hold is inside its bound, and nothing has happened for
 * `quietMs` after the flag, or for `quietWithoutFlagMs` without it, and a first sync has seen its history end; or when `deadlineMs` have passed since it started, holds or not. Otherwise it says
 * when to look again, one poll later. It needs no timer of its own: the caller sets one for `recheckAt`.
 */
export function judge(phase: OpenPhase, { now, startedAt, activityAt, buffering, holds, awaitingHistory, budgetSpent, readsSpent }: Signals, timing: SyncTiming): Verdict {
	if (budgetSpent) return { done: true, stop: 'budget' }
	if (readsSpent) return { done: true, stop: 'reads' }
	const deadline = startedAt + timing.deadlineMs
	const flagged = phase === 'settling'
	const held = holds.some((hold) => now < hold.startedAt + hold.boundMs)
	if (!buffering && !held && !awaitingHistory && now >= activityAt + (flagged ? timing.quietMs : timing.quietWithoutFlagMs)) return { done: true, stop: flagged ? 'drained' : 'quiet' }
	if (now >= deadline) return { done: true, stop: 'deadline' }
	return { done: false, recheckAt: Math.min(deadline, now + timing.pollMs) } // every tick also writes what Baileys holds
}
