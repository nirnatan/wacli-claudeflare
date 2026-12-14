export const DEFAULT_INTERVAL_MINUTES = 15
const MAX_INTERVAL_MINUTES = 1_440 // a day

export interface SyncInterval {
	readonly ms: number
	readonly fallback: boolean // the variable was set and is not a whole number from 1 to 1440, so the default applies; the sync line says so
}

/** The only reader of `env.SYNC_INTERVAL_MINUTES`. Anything but a whole number of minutes from 1 to 1440 is the default, so a typo cannot stop the schedule. */
export function syncInterval(env: Env): SyncInterval {
	const raw: unknown = env.SYNC_INTERVAL_MINUTES
	const minutes = typeof raw === 'string' && /^[0-9]{1,4}$/.test(raw) ? Number(raw) : NaN
	if (minutes >= 1 && minutes <= MAX_INTERVAL_MINUTES) return { ms: minutes * 60_000, fallback: false }
	return { ms: DEFAULT_INTERVAL_MINUTES * 60_000, fallback: raw !== undefined }
}
