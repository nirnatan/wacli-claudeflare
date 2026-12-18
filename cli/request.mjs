import { createHash, randomBytes } from 'node:crypto'
import { link, lstat, open, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { EXIT, Failure, exitForStatus, usage } from './errors.mjs'

/** The header the service puts on every authenticated REST answer: the build id of the `wa` it serves at `/wa.mjs`. */
export const BUILD_HEADER = 'Wa-Cli-Build'

/** The parameters that may also be read from stdin, as `--<name>-stdin`: a text can be long, and a process list shows every argument. */
export const STDIN_FLAGS = new Set(['text'])

/** A flag's text as the service takes it. A number that does not read as one is sent as it is, and the service refuses it in its own words. */
function valueOf(param, flag) {
  if (param.type === 'integer' && /^-?[0-9]+$/.test(flag)) return Number(flag)
  return flag
}

/** One path segment: `encodeURIComponent` leaves dots, and a URL parser resolves `.` and `..`, so either would reach another route. */
function segment(param, value) {
  const encoded = encodeURIComponent(value)
  if (encoded === '' || encoded === '.' || encoded === '..') throw usage(`--${param.name} must be an id as the service printed it`)
  return encoded
}

/** The request REST takes for this command: path parameters in the path, query parameters in the query, body parameters as one JSON object. */
export function buildRequest(command, flags, { url, account, token }) {
  let path = command.path
  const query = new URLSearchParams()
  const body = {}
  for (const param of command.params) {
    const flag = flags[param.name]
    if (flag === undefined) {
      if (param.required) throw usage(`--${param.name} is required`)
      continue
    }
    if (param.in === 'local') continue // the CLI's own flag, where a download goes: never sent
    const value = param.type === 'boolean' ? flag : valueOf(param, flag)
    if (param.in === 'path') path = path.replace(`:${param.name}`, segment(param, String(value)))
    else if (param.in === 'query') query.set(param.name, String(value))
    else body[param.name] = value
  }
  const hasBody = command.params.some((param) => param.in === 'body')
  const search = query.size > 0 ? `?${query}` : ''
  const headers = { Authorization: `Bearer ${token}`, Accept: command.answer === 'bytes' ? '*/*' : 'application/json', 'User-Agent': 'wa-cli' }
  if (hasBody) headers['Content-Type'] = 'application/json'
  return { url: `${url}/v1/accounts/${encodeURIComponent(account)}${path}${search}`, init: { method: command.method, headers, ...(hasBody ? { body: JSON.stringify(body) } : {}), redirect: 'manual' } }
}

const parse = (text) => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

const isRefusal = (parsed) => isObject(parsed) && isObject(parsed.error) && typeof parsed.error.code === 'string'

/** Why no answer came, by what the platform says and never by its message, which can quote the address. */
function failedToReach(error, timeoutMs) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return new Failure('cli_timeout', `no answer within ${timeoutMs / 1000} seconds`, EXIT.network)
  const cause = typeof error?.cause?.code === 'string' && /^[A-Z_0-9]{1,40}$/.test(error.cause.code) ? ` (${error.cause.code})` : ''
  return new Failure('cli_network', `the service could not be reached${cause}`, EXIT.network)
}

/** The one request, cut off by the timeout whether the answer or its body is slow; the redirect is never followed (the request says so). */
async function fetchOnce({ url, init }, fetch, timeoutMs) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    throw failedToReach(error, timeoutMs)
  }
}

async function textOf(response, timeoutMs) {
  try {
    return await response.text()
  } catch (error) {
    throw failedToReach(error, timeoutMs)
  }
}

/** A refusal the service sent, as the error object to print with the exit its status gives; anything else is `cli_bad_response`, whatever the status. */
function refused(response, parsed) {
  const { status } = response
  if (isRefusal(parsed)) {
    const retryAfter = Number.parseInt(response.headers.get('retry-after') ?? '', 10)
    const withRetry = Number.isInteger(retryAfter) && parsed.error.retryAfterSeconds === undefined ? { error: { ...parsed.error, retryAfterSeconds: retryAfter } } : parsed
    return { stderr: JSON.stringify(withRetry), exit: exitForStatus(status), build: response.headers.get(BUILD_HEADER) }
  }
  throw new Failure('cli_bad_response', `the service answered ${status} with something that is not its error shape`, EXIT.network)
}

/**
 * Sends it and says what to print where. A success is the service's body as it came (stdout, exit 0, a held `sync` too: its `outcome` says so).
 * A refusal is the service's error object (stderr) with the exit its status gives. Anything that is not the service's JSON object is a `cli_`
 * error with exit 7, whatever the status, a Cloudflare 502 page included: the body of an error page is never printed.
 */
export async function send(request, { fetch, timeoutMs }) {
  const response = await fetchOnce(request, fetch, timeoutMs)
  const text = await textOf(response, timeoutMs)
  const parsed = parse(text)
  const { status } = response
  if (status >= 200 && status < 300) {
    if (!isObject(parsed)) throw new Failure('cli_bad_response', `the service answered ${status} with something that is not one JSON object`, EXIT.network)
    if (Object.hasOwn(parsed, 'error')) throw new Failure('cli_bad_response', `the service answered ${status} with an error object, which it never does`, EXIT.network) // no command's success has a top-level error
    return { stdout: text, exit: EXIT.ok, build: response.headers.get(BUILD_HEADER) }
  }
  return refused(response, parsed)
}

const exists = async (path) => {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

const unwritable = () => usage('the file could not be written: check --out, that its folder exists and is yours to write in, and that the disk has room')

/** The one place a file name is taken from the command line. `-` is refused: binary never goes to a terminal, and a file called `-` is a mistake. */
function checkedOut(out) {
  if (out === '' || out === '-' || out.includes('\0')) throw usage('--out must be a file name, not - (a download is never written to the terminal)')
  return out
}

/** Moves the finished download into place: `link` fails when the name is taken, so two runs, or a file that appeared meanwhile, never replace one unasked. */
async function place(temp, target, overwrite) {
  try {
    if (overwrite) await rename(temp, target)
    else await link(temp, target)
  } catch (error) {
    throw error?.code === 'EEXIST' ? usage('--out names a file that exists; add --overwrite to replace it') : unwritable()
  } finally {
    await rm(temp, { force: true })
  }
}

/** What the service sends a file's own SHA-256 as, base64 of 32 bytes (the header `Wa-Sha256`). Anything else is not checked against. */
const SHA256_HEADER = /^[A-Za-z0-9+/]{43}=$/

/** The same shape as `mimeOf` in src/media/answer.ts: a plain `type/subtype` the service made, never a header echoed. */
const PLAIN_MIME = /^[a-z0-9][a-z0-9._+-]{0,60}\/[a-z0-9][a-z0-9._+-]{0,60}$/

/**
 * A download: the file goes to `out` whole or not at all. It is written to a private temporary file beside it and moved into place once the
 * service has sent every byte and, when the service says what the sender stated the file's SHA-256 to be, the bytes hash to it, so a stream the
 * service aborts (a file that failed its integrity check) or bytes that do not match leave nothing at `out`. An existing file is not replaced
 * without `overwrite`, and is checked before the request, so nothing is fetched for a name that is taken.
 */
export async function download(request, { fetch, timeoutMs, out, overwrite }) {
  const target = checkedOut(out)
  if (!overwrite && (await exists(target))) throw usage('--out names a file that exists; add --overwrite to replace it')
  const response = await fetchOnce(request, fetch, timeoutMs)
  const { status } = response
  const type = response.headers.get('content-type') ?? ''
  if (status < 200 || status >= 300 || type.startsWith('application/json')) {
    const text = await textOf(response, timeoutMs)
    if (status >= 200 && status < 300) throw new Failure('cli_bad_response', `the service answered ${status} with JSON where a file was expected`, EXIT.network)
    return refused(response, parse(text))
  }
  if (!response.body) throw new Failure('cli_bad_response', `the service answered ${status} with no file`, EXIT.network)
  const temp = join(dirname(target), `.${basename(target)}.${randomBytes(8).toString('hex')}.part`)
  let handle
  try {
    handle = await open(temp, 'wx', 0o600)
  } catch {
    throw unwritable()
  }
  const hash = createHash('sha256')
  const reader = response.body.getReader()
  let size = 0
  try {
    for (;;) {
      let step
      try {
        step = await reader.read()
      } catch (error) {
        throw failedToReach(error, timeoutMs) // the service's side: the stream broke or the time ran out
      }
      if (step.done) break
      hash.update(step.value)
      size += step.value.byteLength
      try {
        await handle.write(step.value)
      } catch {
        void reader.cancel().catch(() => {})
        throw unwritable() // this machine's side: the disk is full or the file cannot be written
      }
    }
    const stated = response.headers.get('wa-sha256')
    if (stated !== null && SHA256_HEADER.test(stated) && hash.digest('base64') !== stated) throw new Failure('cli_integrity', 'the file did not match the SHA-256 the sender stated for it, so it was not saved', EXIT.network)
  } catch (error) {
    await handle.close().catch(() => {})
    await rm(temp, { force: true })
    throw error
  }
  await handle.close()
  await place(temp, target, overwrite)
  const mime = PLAIN_MIME.test(type) ? type : undefined
  return { stdout: JSON.stringify({ saved: true, file: target, bytes: size, ...(mime ? { mime } : {}) }), exit: EXIT.ok, build: response.headers.get(BUILD_HEADER) }
}
