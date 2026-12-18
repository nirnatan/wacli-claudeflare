import { ACCOUNT_NAME_FIELD, ACCOUNT_NAME_HELP, DEFAULT_ACCOUNT } from '../../src/account-name'
import { ROUTES } from '../../src/api/routes'
import type { Route } from '../../src/api/routes'
import type { CommandEffect } from '../../src/commands/define'
import { commandEntries } from '../../src/commands/registry'
import { SERVER_INSTRUCTIONS } from '../../src/mcp/instructions'
import { toolsFor } from '../../src/mcp/tools'
import type { McpTool } from '../../src/mcp/tools'
import type { Scope } from '../../src/scopes'

/**
 * What the CLI may ever expose, whatever a token carries. `send` is in by the owner's decision (2026-12-18, PLAN.md PR 9): a pipeline can send in a loop, so
 * the service bounds sends itself (a rate in the `messages.send` command), a key must be one the owner made able to send, a send must name a chat id with its JID,
 * and a key that sends to listed chats reaches only its list. `admin` stays out: pairing, unlinking and the keys are the pages'.
 */
export const CLI_SCOPES: readonly Scope[] = ['read', 'sync', 'send']

export type ParamSource = 'path' | 'query' | 'body' | 'local' // `local` is the CLI's own flag, never sent

export interface SpecParam {
	name: string
	in: ParamSource
	required: boolean
	type: 'string' | 'integer' | 'boolean'
	description: string
	enum?: readonly string[]
	default?: unknown
}

export interface SpecCommand {
	name: string // what the CLI is called with: the tool name with its first underscore a space
	tool: string
	effect: CommandEffect
	description: string
	answer: 'json' | 'bytes' // `bytes`: the route answers a file, which the CLI writes to the file `--out` names
	method: Route['method']
	path: string // under /v1/accounts/:account
	params: readonly SpecParam[]
}

export interface Spec {
	instructions: string
	account: { default: string; pattern: string; help: string } // the service's own rule, so the CLI refuses a name before it reaches a URL
	commands: readonly SpecCommand[]
}

type Property = { type?: unknown; description?: unknown; enum?: unknown; default?: unknown }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

function paramOf(tool: string, name: string, property: Property, required: boolean, source: ParamSource): SpecParam {
	const { type, description } = property
	if (type !== 'string' && type !== 'integer' && type !== 'boolean') throw new Error(`${tool}.${name} has a schema type the CLI cannot make a flag of`)
	if (typeof description !== 'string' || description === '') throw new Error(`${tool}.${name} has no description`)
	const values = property.enum
	if (values !== undefined && !(Array.isArray(values) && values.every((value) => typeof value === 'string'))) throw new Error(`${tool}.${name} has an enum that is not all text`)
	return { name, in: source, required, type, description, ...(values === undefined ? {} : { enum: values }), ...(property.default === undefined ? {} : { default: property.default }) }
}

/** The flags a download adds: where the file goes. The CLI never writes bytes to a terminal, and never replaces a file unasked. */
const FILE_FLAGS: readonly SpecParam[] = [
	{ name: 'out', in: 'local', required: true, type: 'string', description: 'The file to write the download to. It is written whole or not at all, never to the terminal.' },
	{ name: 'overwrite', in: 'local', required: false, type: 'boolean', description: 'Replace the file if it exists; without it an existing file is an error and nothing is downloaded.' },
]

/** What the CLI offers: the tools a key may call that the CLI may expose, each with the route that REST serves it by. Everything in it comes from the registry. */
export function buildSpec(tools: readonly McpTool[] = toolsFor(CLI_SCOPES)): Spec {
	const effects = new Map(commandEntries.map(([name, entry]) => [name, entry.effect]))
	const commands = tools.map(({ command, scope, definition, answer: given }): SpecCommand => {
		const tool = definition.name
		if (!CLI_SCOPES.includes(scope)) throw new Error(`${tool} needs the ${scope} scope, which the CLI never exposes`)
		const matches = ROUTES.filter((route) => route.command === command)
		const [row] = matches
		if (matches.length !== 1 || row === undefined) throw new Error(`${tool} has ${matches.length} REST routes, and the CLI needs exactly one`)
		const properties = isRecord(definition.inputSchema.properties) ? definition.inputSchema.properties : {}
		const required = new Set(definition.inputSchema.required ?? [])
		const inPath = new Set([...row.path.matchAll(/:([a-z]+)/g)].map((match) => match[1]!))
		const names = Object.keys(properties)
		for (const name of inPath) if (!names.includes(name)) throw new Error(`${tool}: the path names :${name}, which is not a parameter`)
		const params = names.map((name) => {
			const source: ParamSource | undefined = inPath.has(name) ? 'path' : row.params[name]
			if (source === undefined) throw new Error(`${tool}.${name} is a parameter and the route says where it goes: nowhere`)
			return paramOf(tool, name, properties[name] as Property, required.has(name), source)
		})
		const answer = given ?? 'json'
		return { name: tool.replace('_', ' '), tool, effect: effects.get(command)!, description: definition.description ?? '', answer, method: row.method, path: row.path, params: answer === 'bytes' ? [...params, ...FILE_FLAGS] : params }
	})
	return { instructions: SERVER_INSTRUCTIONS, account: { default: DEFAULT_ACCOUNT, pattern: ACCOUNT_NAME_FIELD.pattern, help: ACCOUNT_NAME_HELP }, commands }
}
