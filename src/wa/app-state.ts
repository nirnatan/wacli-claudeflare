import type { AuthenticationCreds } from 'baileys'

/**
 * Creds as this service keeps them. A pairing writes `appStateOwed`: the account is owed Baileys' initial app-state sync (saved names, archive, pin,
 * mute), and the number is how many more times a run may call it. It goes when the key store holds every collection, whoever synced them, or when
 * the tries are spent. Creds without it were paired before history was on, or are owed nothing. Baileys merges every `creds.update` into this
 * object, so the field is saved with the rest and goes with them at a logout.
 */
export type ServiceCreds = AuthenticationCreds & { appStateOwed?: number }

export const APP_STATE = {
	tries: 3, // runs that call `resyncAppState`; a run with no app-state key yet spends none
	holdMs: 30_000, // how long a run holds open for the call: a guess, a real first snapshot's time is not measured
} as const

/**
 * What a run that started owing the sync did about it. `synced`: the key store holds every collection, so nothing is owed. Otherwise: `owed` (nothing
 * asked: the first sync, whose call is Baileys' own, or a run the flag never reached), `noKeys` (the phone's app-state key has not arrived, so the call
 * could only fail), `late` (less than the hold left before the deadline), or the run called and the store is still short: `incomplete` (it returned),
 * `failed` (it threw), `cut` (the run ended first).
 */
export type AppStateResult = 'synced' | 'owed' | 'noKeys' | 'late' | 'incomplete' | 'failed' | 'cut'

export interface AppStateReport {
	result: AppStateResult
	triesLeft: number // after this run; 0 with a result other than `synced` means the service gave up and owes nothing more
	ms?: number // the call's time, when this run called
}
