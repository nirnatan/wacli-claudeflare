export const DEFAULT_ACCOUNT = 'default'

const MAX_LENGTH = 32
const PATTERN = `[a-z0-9][a-z0-9\\-]{0,${MAX_LENGTH - 1}}` // the escaped hyphen keeps it valid as an HTML pattern, which compiles with the v flag

export const ACCOUNT_NAME = new RegExp(`^${PATTERN}$`)

export const ACCOUNT_NAME_FIELD = { pattern: PATTERN, maxLength: MAX_LENGTH }

export const ACCOUNT_NAME_HELP = `Use 1 to ${MAX_LENGTH} lowercase letters, digits or hyphens, starting with a letter or digit.`
