import { EXIT, Failure, exitForStatus, usage } from './errors.mjs'

/** The header the service puts on every authenticated REST answer: the build id of the `wa` it serves at `/wa.mjs`. */
export const BUILD_HEADER = 'Wa-Cli-Build'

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
    const value = param.type === 'boolean' ? flag : valueOf(param, flag)
    if (param.in === 'path') path = path.replace(`:${param.name}`, segment(param, String(value)))
    else if (param.in === 'query') query.set(param.name, String(value))
    else body[param.name] = value
  }
  const hasBody = command.params.some((param) => param.in === 'body')
  const search = query.size > 0 ? `?${query}` : ''
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json', 'User-Agent': 'wa-cli' }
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

/**
 * Sends it and says what to print where. A success is the service's body as it came (stdout, exit 0, a held `sync` too: its `outcome` says so).
 * A refusal is the service's error object (stderr) with the exit its status gives. Anything that is not the service's JSON object is a `cli_`
 * error with exit 7, whatever the status, a Cloudflare 502 page included: the body of an error page is never printed.
 */
export async function send({ url, init }, { fetch, timeoutMs }) {
  let response
  let text
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
    text = await response.text()
  } catch (error) {
    throw failedToReach(error, timeoutMs)
  }
  const parsed = parse(text)
  const { status } = response
  if (status >= 200 && status < 300) {
    if (!isObject(parsed)) throw new Failure('cli_bad_response', `the service answered ${status} with something that is not one JSON object`, EXIT.network)
    if (Object.hasOwn(parsed, 'error')) throw new Failure('cli_bad_response', `the service answered ${status} with an error object, which it never does`, EXIT.network) // no command's success has a top-level error
    return { stdout: text, exit: EXIT.ok, build: response.headers.get(BUILD_HEADER) }
  }
  if (isRefusal(parsed)) {
    const retryAfter = Number.parseInt(response.headers.get('retry-after') ?? '', 10)
    const withRetry = Number.isInteger(retryAfter) && parsed.error.retryAfterSeconds === undefined ? { error: { ...parsed.error, retryAfterSeconds: retryAfter } } : parsed
    return { stderr: JSON.stringify(withRetry), exit: exitForStatus(status), build: response.headers.get(BUILD_HEADER) }
  }
  throw new Failure('cli_bad_response', `the service answered ${status} with something that is not its error shape`, EXIT.network)
}
