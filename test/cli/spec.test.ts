import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ROUTES } from '../../src/api/routes'
import { allTools } from '../../src/mcp/tools'
import { AGENT_SCOPES } from '../../src/scopes'
import { buildSpec } from './spec'

const SPEC_FILE = resolve(import.meta.dirname, '../../cli/spec.json')

describe('the CLI spec', () => {
	it('is what the registry makes now; `npm run gen:cli` rewrites it', () => {
		const text = `${JSON.stringify(buildSpec(), null, '\t')}\n`
		if (process.env.CLI_SPEC_WRITE === '1') writeFileSync(SPEC_FILE, text)
		expect(readFileSync(SPEC_FILE, 'utf8')).toBe(text)
	})

	it('has a subcommand for every tool and for nothing the agent token cannot call', () => {
		const spec = buildSpec()
		expect(spec.commands.map((command) => command.tool)).toEqual(allTools().map((tool) => tool.definition.name))
		expect(allTools().every((tool) => AGENT_SCOPES.includes(tool.scope))).toBe(true) // a send tool is PR 9's decision, and the CLI gains no send subcommand without it
		expect(spec.commands).toHaveLength(ROUTES.length)
	})

	it('names a subcommand by the tool name with its first underscore a space', () => {
		expect(buildSpec().commands.map((command) => command.name)).toEqual(['account status', 'sync', 'chats list', 'chats get', 'chats lookup', 'chats find', 'messages list', 'messages search', 'messages since', 'messages get', 'contacts list'])
	})

	it('puts each parameter where the route table sends it', () => {
		const spec = buildSpec()
		const sources = (tool: string) => Object.fromEntries(spec.commands.find((command) => command.tool === tool)!.params.map((param) => [param.name, param.in]))
		expect(sources('messages_list')).toEqual({ chat: 'path', since: 'query', cursor: 'query', limit: 'query' })
		expect(sources('messages_search')).toEqual({ query: 'body', chat: 'body', cursor: 'body', limit: 'body' })
	})
})
