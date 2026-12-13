export const DEFAULT_ACCOUNT = 'default'

const MAX_LENGTH = 32
const MAX_DIGIT_RUN = 6 // a longer run could be a phone number, and the name is logged and in every URL
const PATTERN = `(?!.*\\d{${MAX_DIGIT_RUN + 1}})[a-z0-9][a-z0-9\\-]{0,${MAX_LENGTH - 1}}` // the escaped hyphen keeps it valid as an HTML pattern, which compiles with the v flag

export const ACCOUNT_NAME = new RegExp(`^${PATTERN}$`)

export const ACCOUNT_NAME_FIELD = { pattern: PATTERN, maxLength: MAX_LENGTH }

export const ACCOUNT_NAME_HELP = `Use 1 to ${MAX_LENGTH} lowercase letters, digits or hyphens, starting with a letter or digit, with no run of ${MAX_DIGIT_RUN + 1} or more digits, so a phone number cannot be a name.`
