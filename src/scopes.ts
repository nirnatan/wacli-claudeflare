export const SCOPES = ['read', 'sync', 'send', 'admin'] as const

/** What a credential may do. `admin` is pairing, cancelling and unlinking, and no bearer carries it. */
export type Scope = (typeof SCOPES)[number]

/** The pages' signed-in session: the owner at a browser. */
export const ALL_SCOPES: readonly Scope[] = SCOPES

/** Every bearer token, today. `send` is decided with PR 9. */
export const AGENT_SCOPES: readonly Scope[] = ['read', 'sync']

/** What a generated key carries when the owner marked it as one that may send. The secrets never do. */
export const SEND_KEY_SCOPES: readonly Scope[] = [...AGENT_SCOPES, 'send']

/** What a generated key may send: nothing, only to the chats the owner listed for it, or to any chat. Chosen on the pages; the scopes alone do not say which. */
export const SEND_MODES = ['none', 'listed', 'any'] as const
export type SendMode = (typeof SEND_MODES)[number]

/** Who is calling an account: what the credential carries and, for a generated key, which key, so the account applies that key's own list of chats. Nothing a caller sends names a key. */
export interface Caller {
	readonly scopes: readonly Scope[]
	readonly keyId: number | null // null when the credential is not a generated key
	readonly viaMcp?: boolean // the call came in through the MCP endpoint, whose result may be shaped for a model
}

/** The pages' signed-in owner: every scope, and no key. */
export const PAGES_CALLER: Caller = { scopes: ALL_SCOPES, keyId: null }

/** Reads a caller that crossed an RPC, which checks no type: anything but a list of scopes carries none, anything but a whole number is no key. */
export const callerOf = (given: unknown): Required<Caller> => {
	const { scopes, keyId, viaMcp } = (typeof given === 'object' && given !== null ? given : {}) as Partial<Record<keyof Caller, unknown>>
	return { scopes: Array.isArray(scopes) ? scopes : [], keyId: typeof keyId === 'number' && Number.isInteger(keyId) ? keyId : null, viaMcp: viaMcp === true }
}
