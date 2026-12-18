import { DEFAULT_ACCOUNT } from './account-name'
import type { KeyGrant } from './api-key'
import { log, unexpectedLine } from './log'
import type { PagesGrant } from './page-auth'
import { describeError } from './wa/errors'

export const AUTH_CACHE_MS = 30_000
export const FAILED_LOOKUP_MS = 10_000

/** What the gateway asks the default account, in one call: the generated API keys and how the pages sign in. */
export interface DeploymentAuth {
	readonly keys: readonly KeyGrant[]
	readonly pages: PagesGrant
}

/** Thrown for every request that finds the lookup failed. The failure was logged once, when it happened, so the gateway answers without a line of its own. */
export class AuthLookupFailed extends Error {
	constructor() {
		super('the key could not be checked; try again shortly')
	}
}

// At most one call per AUTH_CACHE_MS per isolate, absence included. A failed lookup is kept for FAILED_LOOKUP_MS.
let entry: { readonly state: Promise<DeploymentAuth>; until: number } | undefined

/** Drops what this isolate knows, so the isolate that changed the key, the password or the Access setting uses the new one at once. Other isolates learn within AUTH_CACHE_MS. */
export function forgetDeploymentAuth(): void {
	entry = undefined
}

export function deploymentAuth(env: Env): Promise<DeploymentAuth> {
	const now = Date.now()
	if (entry !== undefined && now < entry.until) return entry.state // a burst shares one call
	const mine: { state: Promise<DeploymentAuth>; until: number } = {
		state: env.ACCOUNT.getByName(DEFAULT_ACCOUNT).deploymentAuth().catch((err: unknown) => {
			mine.until = Date.now() + FAILED_LOOKUP_MS
			log(unexpectedLine('api', describeError(err)))
			throw new AuthLookupFailed()
		}),
		until: now + AUTH_CACHE_MS,
	}
	entry = mine
	return mine.state
}
