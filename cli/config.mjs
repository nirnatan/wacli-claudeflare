import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { config } from './errors.mjs'
import { SPEC } from './spec.mjs'

export const DEFAULT_ACCOUNT = SPEC.account.default
const ACCOUNT_NAME = new RegExp(`^${SPEC.account.pattern}$`)

/** A relative XDG_CONFIG_HOME is refused: it would put the token under the working directory, possibly a repository. */
export function configPath(env) {
  if (env.XDG_CONFIG_HOME && !isAbsolute(env.XDG_CONFIG_HOME)) throw config('XDG_CONFIG_HOME must be an absolute path')
  const base = env.XDG_CONFIG_HOME ? env.XDG_CONFIG_HOME : join(env.HOME ?? homedir(), '.config')
  return join(base, 'wa-cli', 'config.json')
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])
const HOST_NAME = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])$/ // the URL parser keeps $ ( ) ; & ` " { } * in a host, and the stale notice writes the origin into a curl line

/** The base URL's origin. The bearer travels in every request, so plain http is for this machine only; a path, query or fragment would change every request's path. */
export function checkedUrl(text) {
  let url
  try {
    url = new URL(text)
  } catch {
    throw config('the base URL is not a URL')
  }
  if (url.username !== '' || url.password !== '') throw config('the base URL must not carry a user name or password')
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) throw config('the base URL must be https (http only for localhost)')
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') throw config('the base URL must be an origin only, as https://host[:port], with no path, query or fragment')
  if (!HOST_NAME.test(url.hostname)) throw config('the base URL must have a plain host name: letters, digits, dots and hyphens, or an IP address')
  return url.origin
}

/** The service's own account-name rule, so a name like `..` never reaches a URL. The name is not echoed. */
export function checkedAccount(text, source) {
  if (!ACCOUNT_NAME.test(text)) throw config(`${source} is not an account name. ${SPEC.account.help}`)
  return text
}

/** A token is one header value of printable ASCII with no space, and a trailing newline from a file is not part of it. */
export function checkedToken(text) {
  const token = text.trim()
  if (token === '' || /[^!-~]/.test(token)) throw config('the token is empty or holds a space or a control character')
  return token
}

/** What the file holds, or null when there is none. A file other users can read is refused: it holds the token. */
function readFile(path, platform) {
  if (!existsSync(path)) return null
  if (platform !== 'win32' && (statSync(path).mode & 0o077) !== 0) throw config(`${path} can be read by other users: run chmod 600 on it, or log in again`)
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw config(`${path} is not JSON`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw config(`${path} must hold one JSON object`)
  return parsed
}

const text = (value) => (typeof value === 'string' && value !== '' ? value : undefined)

/**
 * The environment first (WA_URL, WA_ACCOUNT, WA_TOKEN), then the file for what the environment lacks. The file is not opened when the
 * environment has the URL and the token, so a stray file cannot break a run that does not need it.
 */
export function loadConfig({ env, platform }) {
  const fromEnv = { url: text(env.WA_URL), account: text(env.WA_ACCOUNT), token: text(env.WA_TOKEN) }
  const path = fromEnv.url && fromEnv.token ? null : configPath(env)
  const file = path === null ? null : readFile(path, platform)
  const url = fromEnv.url ?? text(file?.url)
  const token = fromEnv.token ?? text(file?.token)
  if (!url) throw config(`no base URL: set WA_URL, or run wa login (reads ${path})`)
  if (!token) throw config(`no token: set WA_TOKEN, or pipe it to wa login --token-stdin (reads ${path})`)
  const account = fromEnv.account ? checkedAccount(fromEnv.account, 'WA_ACCOUNT') : text(file?.account) ? checkedAccount(file.account, `the account in ${path}`) : DEFAULT_ACCOUNT
  return { url: checkedUrl(url), account, token: checkedToken(token) }
}

/** A value shown only once it passed its check; otherwise why it did not, in words that never quote it. */
function shown(raw, check) {
  if (raw === undefined) return { value: null }
  try {
    return { value: check(raw) }
  } catch (error) {
    return { value: null, problem: error.message }
  }
}

/** Where each setting comes from, and never the token. */
export function describeConfig({ env, platform }) {
  const path = configPath(env)
  let file = null
  let fileState = 'absent'
  try {
    file = readFile(path, platform)
    if (file) fileState = 'ok'
  } catch {
    fileState = 'unusable: readable by other users, or not a JSON object'
  }
  const source = (name, key) => (text(env[name]) ? `env ${name}` : text(file?.[key]) ? 'file' : 'missing')
  const account = text(env.WA_ACCOUNT) ?? text(file?.account)
  return {
    file: path,
    fileState,
    url: { from: source('WA_URL', 'url'), ...shown(text(env.WA_URL) ?? text(file?.url), checkedUrl) },
    account: { from: text(env.WA_ACCOUNT) ? 'env WA_ACCOUNT' : text(file?.account) ? 'file' : 'default', ...(account === undefined ? { value: DEFAULT_ACCOUNT } : shown(account, (name) => checkedAccount(name, 'the account'))) },
    token: { from: source('WA_TOKEN', 'token') },
  }
}

const unwritable = (path, error) => config(`${path} could not be written${/^[A-Z_0-9]{1,40}$/.test(error?.code ?? '') ? ` (${error.code})` : ''}`)

/**
 * Writes the file with the owner alone able to read it, in a directory no one else can write to. The temporary file has a name no one can
 * guess and is created exclusively, so nothing planted there is followed; it is moved into place, so an old wider file is replaced, not kept.
 */
export function writeConfig({ env, platform }, { url, account, token }) {
  const path = configPath(env)
  const directory = dirname(path)
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
  } catch (error) {
    throw unwritable(path, error)
  }
  if (platform !== 'win32') {
    const { uid, mode } = statSync(directory)
    if (uid !== process.getuid() || (mode & 0o022) !== 0) throw config(`${directory} must be yours and writable by you alone: run chmod 700 on it`)
  }
  const temporary = join(directory, `.config.${randomBytes(12).toString('hex')}.tmp`)
  try {
    writeFileSync(temporary, `${JSON.stringify({ url, account, token }, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    chmodSync(temporary, 0o600)
    renameSync(temporary, path)
  } catch (error) {
    throw unwritable(path, error)
  } finally {
    rmSync(temporary, { force: true }) // a write that failed after the open leaves a partial file; after the rename there is none
  }
  return path
}
