import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { checkedToken, checkedUrl, DEFAULT_ACCOUNT, describeConfig, loadConfig, writeConfig } from './config.mjs'
import { EXIT, Failure, usage } from './errors.mjs'
import { commandHelp, programHelp } from './help.mjs'
import { buildRequest, send } from './request.mjs'

const DEFAULT_TIMEOUT_SECONDS = 90 // a sync runs up to a minute

const loadSpec = () => JSON.parse(readFileSync(new URL('./spec.json', import.meta.url), 'utf8'))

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

/** A parse failure in the CLI's words: Node's own text can quote what was typed, and a mistyped flag can hold a token. */
function parsed(args, options) {
  try {
    return parseArgs({ args, options, allowPositionals: true, allowNegative: true })
  } catch (error) {
    const flag = /'(--[a-zA-Z0-9-]+)/.exec(error.message)?.[1]
    if (flag === '--token') throw usage('the token is never a flag: use WA_TOKEN or `wa login --token-stdin`')
    const reasons = { ERR_PARSE_ARGS_UNKNOWN_OPTION: 'is not a flag of this command', ERR_PARSE_ARGS_INVALID_OPTION_VALUE: 'needs a value' }
    throw usage(`${flag ?? 'an argument'} ${reasons[error.code] ?? 'was not understood'}: run wa <command> --help`)
  }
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
  const path = writeConfig(ctx.env, { url: checkedUrl(values.url), account: values.account ?? DEFAULT_ACCOUNT, token: checkedToken(text) })
  return { stdout: JSON.stringify({ configured: true, file: path }), exit: EXIT.ok }
}

async function dispatch(argv, ctx) {
  const spec = loadSpec()
  const [first] = argv
  if (first === undefined || first === '--help' || first === '-h' || first === 'help') return { stdout: programHelp(spec), exit: EXIT.ok }
  if (first === 'login') return login(argv.slice(1), ctx)
  if (first === 'config') {
    if (argv.length > 1) throw usage('wa config takes no arguments')
    return { stdout: JSON.stringify(describeConfig(ctx)), exit: EXIT.ok }
  }
  const { command, rest } = resolve(spec, argv)
  const options = { help: { type: 'boolean', short: 'h' }, timeout: { type: 'string' }, ...Object.fromEntries(command.params.map((param) => [param.name, { type: param.type === 'boolean' ? 'boolean' : 'string' }])) }
  const { values, positionals } = parsed(rest, options)
  if (values.help) return { stdout: commandHelp(command), exit: EXIT.ok }
  if (positionals.length > 0) throw usage('flags only: write each value after its flag, as --limit 5')
  const timeoutMs = timeoutOf(values.timeout)
  const request = buildRequest(command, values, loadConfig(ctx))
  return send(command, request, { fetch: ctx.fetch, timeoutMs })
}

/** Runs one invocation and returns its exit code. `ctx` carries everything outside the program: the environment, the streams and `fetch`. */
export async function run(argv, ctx) {
  let result
  try {
    result = await dispatch(argv, ctx)
  } catch (error) {
    if (!(error instanceof Failure)) throw error
    result = { stderr: JSON.stringify({ error: { code: error.code, message: error.message } }), exit: error.exit }
  }
  if (result.stdout !== undefined) ctx.stdout.write(result.stdout.endsWith('\n') ? result.stdout : `${result.stdout}\n`)
  if (result.stderr !== undefined) ctx.stderr.write(`${result.stderr}\n`)
  return result.exit
}
