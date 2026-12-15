import { ROUTES } from '../../src/api/routes'
import type { Route } from '../../src/api/routes'
import { SERVER_INSTRUCTIONS } from '../../src/mcp/instructions'
import { toolsFor } from '../../src/mcp/tools'
import { AGENT_SCOPES } from '../../src/scopes'

export type ParamSource = 'path' | 'query' | 'body'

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
	description: string
	method: Route['method']
	path: string // under /v1/accounts/:account
	params: readonly SpecParam[]
}

export interface Spec {
	instructions: string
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

/** What the CLI offers: the tools the agent's bearer may call, each with the route that REST serves it by. Everything in it comes from the registry. */
export function buildSpec(): Spec {
	const commands = toolsFor(AGENT_SCOPES).map(({ command, definition }): SpecCommand => {
		const tool = definition.name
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
		return { name: tool.replace('_', ' '), tool, description: definition.description ?? '', method: row.method, path: row.path, params }
	})
	return { instructions: SERVER_INSTRUCTIONS, commands }
}
