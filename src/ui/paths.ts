export type AccountAction = 'start' | 'cancel' | 'logout' | 'connect'

/** Every /ui/accounts/... path, and with a capture group as the account, every route pattern for one. */
export const accountPath = (account: string, action?: AccountAction): string => (action ? `/ui/accounts/${account}/${action}` : `/ui/accounts/${account}`)
