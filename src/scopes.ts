export const SCOPES = ['read', 'sync', 'send', 'admin'] as const

/** What a credential may do. `admin` is pairing, cancelling and unlinking, and no bearer carries it. */
export type Scope = (typeof SCOPES)[number]

/** The pages' signed-in session: the owner at a browser. */
export const ALL_SCOPES: readonly Scope[] = SCOPES

/** Every bearer token, today. `send` is decided with PR 9. */
export const AGENT_SCOPES: readonly Scope[] = ['read', 'sync']

/** What a generated key carries when the owner marked it as one that may send. The secrets never do. */
export const SEND_KEY_SCOPES: readonly Scope[] = [...AGENT_SCOPES, 'send']
