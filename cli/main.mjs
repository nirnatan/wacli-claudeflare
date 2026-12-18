import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { checkedAccount, checkedToken, checkedUrl, DEFAULT_ACCOUNT, describeConfig, loadConfig, writeConfig } from './config.mjs'
import { EXIT, Failure, usage } from './errors.mjs'
import { commandHelp, programHelp } from './help.mjs'
import { buildRequest, download, send, STDIN_FLAGS } from './request.mjs'
import { SPEC } from './spec.mjs'

const BUILD_ID = /^[0-9a-f]{12}$/
const DEFAULT_TIMEOUT_SECONDS = 90 // a sync runs up to a minute

/** `wa chats list`, `wa chats_list` and `wa sync` all name a command; the words after it are its flags. */
function resolve(spec, words) {
  const [first, second] = words
  const joined = second !== undefined && !second.startsWith('-') ? `${first} ${second}` : undefined
  const byName = (name) => spec.commands.find((command) => command.name === name || command.tool === name)
  const command = (joined && byName(joined)) ?? byName(first)
  if (command) return { command, rest: words.slice(command.name === first || command.tool === first ? 1 : 2) }
  const group = spec.commands.filter((each) => each.name.startsWith(`${first} `))
  if (group.length > 0) throw usage(`${first} needs one of: ${group.map((each) => each.name.slice(first.length + 1)).join(', ')}`)
  throw usage('no such command: run wa --help')
}

/**
 * The flags, checked by the CLI and not by Node, whose own errors quote what was typed: a mistyped flag can hold a token. A flag is named in an
 * error only when it is one of the command's own; a repeat is refused, since keeping the last of two values hides a mistake.
 */
function parsed(args, options) {
  const { tokens } = parseArgs({ args, options, strict: false, allowPositionals: true, allowNegative: true, tokens: true })
  const values = {}
  const positionals = []
  for (const token of tokens) {
    if (token.kind === 'positional') positionals.push(token.value)
    if (token.kind !== 'option') continue
    if (token.name === 'token' && token.rawName === '--token') throw usage('the token is never a flag: use WA_TOKEN or `wa login --token-stdin`')
    const option = Object.hasOwn(options, token.name) ? options[token.name] : undefined
    const negated = token.rawName.startsWith('--no-')
    if (option === undefined || (negated && option.type !== 'boolean')) throw usage('an unknown flag was given: run wa <command> --help')
    const flag = `--${token.name}`
    if (Object.hasOwn(values, token.name)) throw usage(`${flag} was given twice`)
    if (option.type === 'boolean') {
      if (token.value !== undefined) throw usage(`${flag} takes no value`)
      values[token.name] = !negated
    } else {
      if (token.value === undefined || (!token.inlineValue && token.value.startsWith('-'))) throw usage(`${flag} needs a value (write ${flag}=<value> for one that starts with -)`)
      values[token.name] = token.value
    }
  }
  return { values, positionals }
}

function timeoutOf(text) {
  const seconds = text === undefined ? DEFAULT_TIMEOUT_SECONDS : Number(text)
  if (!(seconds > 0) || !Number.isFinite(seconds)) throw usage('--timeout takes a number of seconds above 0')
  return seconds * 1000
}

async function readAll(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

async function login(rest, ctx) {
  const { values, positionals } = parsed(rest, { url: { type: 'string' }, account: { type: 'string' }, 'token-stdin': { type: 'boolean' }, 'token-file': { type: 'string' } })
  if (positionals.length > 0) throw usage('wa login takes flags only')
  if (values.url === undefined) throw usage('--url is required')
  const account = values.account === undefined ? DEFAULT_ACCOUNT : checkedAccount(values.account, '--account')
  if (Boolean(values['token-stdin']) === (values['token-file'] !== undefined)) throw usage('give the token with exactly one of --token-stdin and --token-file <path>')
  let text
  if (values['token-file'] === undefined) {
    if (ctx.stdin.isTTY) throw usage('pipe the token in; it is never typed as an argument or at a prompt')
    text = await readAll(ctx.stdin)
  } else {
    try {
      text = readFileSync(values['token-file'], 'utf8')
    } catch {
      throw usage('the token file could not be read')
    }
  }
  const path = writeConfig(ctx, { url: checkedUrl(values.url), account, token: checkedToken(text) })
  return { stdout: JSON.stringify({ configured: true, file: path }), exit: EXIT.ok }
}

async function dispatch(argv, ctx) {
  const [first] = argv
  if (first === undefined || first === '--help' || first === '-h' || first === 'help') return { stdout: programHelp(SPEC), exit: EXIT.ok }
  if (first === 'login') return login(argv.slice(1), ctx)
  if (first === 'config') {
    if (argv.length > 1) throw usage('wa config takes no arguments')
    return { stdout: JSON.stringify(describeConfig(ctx)), exit: EXIT.ok }
  }
  const { command, rest } = resolve(SPEC, argv)
  const stdinParams = command.params.filter((param) => STDIN_FLAGS.has(param.name))
  const options = {
    help: { type: 'boolean', short: 'h' },
    timeout: { type: 'string' },
    ...Object.fromEntries(command.params.map((param) => [param.name, { type: param.type === 'boolean' ? 'boolean' : 'string' }])),
    ...Object.fromEntries(stdinParams.map((param) => [`${param.name}-stdin`, { type: 'boolean' }])),
  }
  const { values, positionals } = parsed(rest, options)
  if (values.help) return { stdout: commandHelp(command), exit: EXIT.ok }
  if (positionals.length > 0) throw usage('flags only: write each value after its flag, as --limit 5')
  for (const param of stdinParams) {
    if (!values[`${param.name}-stdin`]) continue
    if (values[param.name] !== undefined) throw usage(`give --${param.name} or --${param.name}-stdin, not both`)
    if (ctx.stdin.isTTY) throw usage(`pipe the ${param.name} in on stdin`)
    values[param.name] = (await readAll(ctx.stdin)).replace(/\r?\n$/, '') // one trailing newline: echo and heredocs add it
  }
  const timeoutMs = timeoutOf(values.timeout)
  const request = buildRequest(command, values, loadConfig(ctx))
  const result = command.answer === 'bytes' ? await download(request, { fetch: ctx.fetch, timeoutMs, out: values.out, overwrite: values.overwrite === true }) : await send(request, { fetch: ctx.fetch, timeoutMs })
  return { ...result, notice: staleNotice(ctx.build, result.build, request.url) }
}

/** Said once per run, as JSON on its own stderr line, and never changes the exit code. The header's value is echoed only when it is a build id. */
function staleNotice(own, served, url) {
  if (typeof own !== 'string' || typeof served !== 'string' || !BUILD_ID.test(served) || served === own) return undefined
  const message = `this wa is build ${own} and the service serves build ${served}: download the matching one with curl -fsSL ${new URL(url).origin}/wa.mjs -o wa.mjs`
  return JSON.stringify({ notice: { code: 'cli_stale', message } })
}

const INTERNAL = new Failure('cli_internal', 'wa failed unexpectedly: this is a bug in wa, not a refusal from the service', EXIT.internal) // never the error's own message, which can quote a value or a path

/**
 * Characters a terminal obeys or a reader cannot see, which JSON leaves raw, as `\u` escapes: C1 and bidirectional controls, the line and
 * paragraph separators, zero-width characters and Unicode tags (invisible text a model still reads; a tag is two escapes, a surrogate pair).
 * They occur only inside strings of a JSON document, so it still parses to the same data. JSON already escapes C0, so ESC and BEL arrive escaped.
 */
const HIDDEN = /[\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu
const unit = (code) => `\\u${code.toString(16).padStart(4, '0')}`
const escapeControls = (text) => text.replace(HIDDEN, (char) => char.split('').map((half) => unit(half.charCodeAt(0))).join(''))

/** Runs one invocation and returns its exit code. `ctx` carries everything outside the program: the environment, the streams and `fetch`. */
export async function run(argv, ctx) {
  let result
  try {
    result = await dispatch(argv, ctx)
  } catch (error) {
    const failure = error instanceof Failure ? error : INTERNAL
    result = { stderr: JSON.stringify({ error: { code: failure.code, message: failure.message } }), exit: failure.exit }
  }
  if (result.stdout !== undefined) ctx.stdout.write(escapeControls(result.stdout.endsWith('\n') ? result.stdout : `${result.stdout}\n`))
  for (const line of [result.stderr, result.notice]) if (line !== undefined) ctx.stderr.write(`${escapeControls(line)}\n`)
  return result.exit
}
