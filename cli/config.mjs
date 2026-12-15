import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { config } from './errors.mjs'

export const DEFAULT_ACCOUNT = 'default'

export function configPath(env) {
  const base = env.XDG_CONFIG_HOME ? env.XDG_CONFIG_HOME : join(env.HOME ?? homedir(), '.config')
  return join(base, 'wa-cli', 'config.json')
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/** The base URL as the requests use it. The bearer travels in every request, so plain http is for this machine only. */
export function checkedUrl(text) {
  let url
  try {
    url = new URL(text)
  } catch {
    throw config('the base URL is not a URL')
  }
  if (url.username !== '' || url.password !== '') throw config('the base URL must not carry a user name or password')
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) throw config('the base URL must be https (http only for localhost)')
  return url.href.replace(/\/+$/, '')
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
 * environment has everything, so a stray file cannot break a run that does not need it.
 */
export function loadConfig({ env, platform }) {
  const path = configPath(env)
  const fromEnv = { url: text(env.WA_URL), account: text(env.WA_ACCOUNT), token: text(env.WA_TOKEN) }
  const file = fromEnv.url && fromEnv.token ? null : readFile(path, platform)
  const url = fromEnv.url ?? text(file?.url)
  const token = fromEnv.token ?? text(file?.token)
  if (!url) throw config(`no base URL: set WA_URL, or run wa login (reads ${path})`)
  if (!token) throw config(`no token: set WA_TOKEN, or pipe it to wa login --token-stdin (reads ${path})`)
  return { url: checkedUrl(url), account: fromEnv.account ?? text(file?.account) ?? DEFAULT_ACCOUNT, token: checkedToken(token), path }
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
  const source = (name, key) => (env[name] ? `env ${name}` : text(file?.[key]) ? 'file' : 'missing')
  return { file: path, fileState, url: { from: source('WA_URL', 'url'), value: env.WA_URL ?? text(file?.url) ?? null }, account: { from: env.WA_ACCOUNT ? 'env WA_ACCOUNT' : text(file?.account) ? 'file' : 'default', value: env.WA_ACCOUNT ?? text(file?.account) ?? DEFAULT_ACCOUNT }, token: { from: source('WA_TOKEN', 'token') } }
}

/** Writes the file with the owner alone able to read it: a new file is made with that mode and moved into place, so an old wider one is replaced, not kept. */
export function writeConfig(env, { url, account, token }) {
  const path = configPath(env)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify({ url, account, token }, null, 2)}\n`, { mode: 0o600, flag: 'w' })
  chmodSync(temporary, 0o600)
  renameSync(temporary, path)
  return path
}
