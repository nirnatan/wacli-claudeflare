export type AccountAction = 'start' | 'cancel' | 'logout' | 'connect' | 'interval' | 'quiet'

/** Every /ui/accounts/... path, and with a capture group as the account, every route pattern for one. */
export const accountPath = (account: string, action?: AccountAction): string => (action ? `/ui/accounts/${account}/${action}` : `/ui/accounts/${account}`)

/** The API keys' pages. The keys belong to the deployment, so no account is in the path. */
export const keyPath = (action: 'create' | 'rotate' | 'revoke' | 'send' | 'chat-add' | 'chat-remove'): string => `/ui/key/${action}`

/** The sending switch. Only the default account sends, so like the keys it has no account in the path. */
export const MODE_PATH = '/ui/mode'

/** The page password's form, and the Access sign-in's two. All belong to the deployment, like the key. */
export const PASSWORD_PATH = '/ui/password'
export const accessPath = (action: 'enable' | 'disable'): string => `/ui/access/${action}`
