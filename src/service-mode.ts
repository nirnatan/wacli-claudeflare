export const SERVICE_MODES = ['read-only', 'read-send'] as const

export type ServiceMode = (typeof SERVICE_MODES)[number]

export interface ServiceModeSetting {
	readonly mode: ServiceMode
	readonly unrecognized?: string // the raw value, when one is set and it is neither mode
}

const isServiceMode = (raw: unknown): raw is ServiceMode => SERVICE_MODES.some((mode) => mode === raw)

/** The only reader of `env.SERVICE_MODE`. Anything but exactly "read-send" is read-only, so a typo cannot switch sending on. */
export function readServiceMode(env: Env): ServiceModeSetting {
	const raw: unknown = env.SERVICE_MODE
	if (isServiceMode(raw)) return { mode: raw }
	return raw === undefined ? { mode: 'read-only' } : { mode: 'read-only', unrecognized: typeof raw === 'string' ? raw : JSON.stringify(raw) }
}
