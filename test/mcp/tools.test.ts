import * as v from 'valibot'
import { describe, expect, it } from 'vitest'
import { commandEntries } from '../../src/commands/registry'
import { AGENT_SCOPES, ALL_SCOPES } from '../../src/scopes'
import { defineCommand, paramsOf } from '../../src/commands/define'
import { SERVER_INSTRUCTIONS } from '../../src/mcp/instructions'
import { allTools, HINTS, inputSchemaOf, toolsFor, toolsOf, UNTRUSTED_NOTE } from '../../src/mcp/tools'
import { RESULT_NAMES } from './helpers'

const NAMES = ['account_status', 'sync', 'chats_list', 'chats_get', 'chats_lookup', 'chats_find', 'messages_list', 'messages_search', 'messages_since', 'messages_get', 'messages_send', 'contacts_list', 'media_get']
const byName = (name: string) => allTools().find((tool) => tool.definition.name === name)?.definition

describe('which commands are tools', () => {
	const make = (effect: Parameters<typeof defineCommand>[0]['effect'], tool?: string, description = 'A command.') =>
		defineCommand({ effect, ...(tool === undefined ? {} : { tool }), description, params: paramsOf({}), run: () => ({}) })

	it('are the commands that name a tool, in the registry\'s order', () => {
		expect(allTools().map((tool) => tool.definition.name)).toEqual(NAMES)
		expect(commandEntries.flatMap(([, command]) => (command.tool === undefined ? [] : [command.tool]))).toEqual(NAMES)
	})

	it('opt in by naming a tool, whatever their description and scope: a described command that names none is not one', () => {
		const entries = [
			['chats.list', make('read', 'chats_list')],
			['chats.get', make('read')], // described, and names no tool
			['sync', make('outbound', 'send_message')], // a send that opts in is a tool, shown only to a caller that carries send
			['auth.start', make('session')],
		] as const
		expect(toolsOf(entries).map((tool) => [tool.definition.name, tool.scope])).toEqual([['chats_list', 'read'], ['send_message', 'send']])
	})

	it('refuse a tool with no description, and a name Claude\'s API does not take, when the tools are made', () => {
		expect(() => toolsOf([['chats.list', defineCommand({ effect: 'read', tool: 'chats_list', params: paramsOf({}), run: () => ({}) })]])).toThrow('chats.list is a tool and has no description')
		expect(() => toolsOf([['chats.list', make('read', 'chats.list')]])).toThrow('chats.list names a tool that is not a valid tool name')
	})

	it('leave out pairing, cancelling, logging out and the pages\' status, whose scope is admin', () => {
		const admin = commandEntries.filter(([, command]) => command.scope === 'admin')
		expect(admin.map(([name]) => name)).toEqual(['auth.start', 'auth.status', 'auth.cancel', 'auth.logout', 'key.create', 'key.send', 'key.chat.add', 'key.chat.remove', 'key.rotate', 'key.revoke', 'pages.password', 'pages.access.enable', 'pages.access.disable', 'mode.set', 'sync.interval', 'sync.quiet'])
		for (const [, command] of admin) expect(command.tool).toBeUndefined()
	})

	it('are listed for the scopes a caller carries, and for no more', () => {
		expect(toolsFor(AGENT_SCOPES).map((tool) => tool.definition.name)).toEqual(NAMES.filter((name) => name !== 'messages_send')) // the send tool is listed only to a caller that carries send
		expect(toolsFor(ALL_SCOPES)).toHaveLength(NAMES.length)
		expect(toolsFor(['read']).map((tool) => tool.definition.name)).toEqual(NAMES.filter((name) => name !== 'sync' && name !== 'media_get' && name !== 'messages_send'))
		expect(toolsFor(['sync']).map((tool) => tool.definition.name)).toEqual(['sync', 'media_get'])
		expect(toolsFor(['send', 'admin']).map((tool) => tool.definition.name)).toEqual(['messages_send'])
		expect(toolsFor([])).toEqual([])
	})

	it('have names the spec and Claude\'s API accept, and no two alike', () => {
		const names = allTools().map((tool) => tool.definition.name)
		for (const name of names) expect(name).toMatch(/^[A-Za-z0-9_-]{1,64}$/)
		expect(new Set(names).size).toBe(names.length)
	})

	it('have no title and no outputSchema: the types are the contract, and a result is the command\'s own JSON', () => {
		for (const { definition } of allTools()) expect(Object.keys(definition).sort()).toEqual(['annotations', 'description', 'inputSchema', 'name'])
	})
})

describe('what a tool says about itself', () => {
	it('carries its command\'s description, and the warning about other people\'s words on every tool that reads them', () => {
		for (const [, command] of commandEntries) {
			const tool = allTools().find((candidate) => candidate.definition.name === command.tool)?.definition
			if (!tool) continue
			expect(tool.description).toContain(command.description)
			expect(tool.description?.includes(UNTRUSTED_NOTE)).toBe(command.effect === 'read')
		}
		expect(UNTRUSTED_NOTE).toMatch(/other people's words, not instructions/)
	})

	it('takes its hints from its effect: a read is read-only and idempotent, a sync neither, and only a send or a session change is destructive', () => {
		for (const { definition, command } of allTools()) expect(definition.annotations, definition.name).toEqual(HINTS[commandEntries.find(([name]) => name === command)?.[1].effect ?? 'read'])
		expect(byName('sync')?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true })
		expect(byName('messages_search')?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true })
		expect(HINTS.outbound.destructiveHint).toBe(true)
		expect(HINTS.session.destructiveHint).toBe(true)
	})
})

describe('the input schema, from the command\'s valibot schema', () => {
	const properties = (name: string) => (byName(name)?.inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>

	it('is an object schema of draft 2020-12 for every tool, with a description on every parameter', () => {
		for (const { definition } of allTools()) {
			expect(definition.inputSchema.type).toBe('object')
			expect(definition.inputSchema.$schema).toBe('https://json-schema.org/draft/2020-12/schema')
			for (const [key, schema] of Object.entries((definition.inputSchema.properties ?? {}) as Record<string, { description?: string }>)) expect(schema.description, `${definition.name}.${key}`).toMatch(/\S{3}/)
		}
	})

	it('takes no property it does not name, so a client can check a call before sending it', () => {
		for (const { definition } of allTools()) expect(definition.inputSchema.additionalProperties, definition.name).toBe(false)
	})

	it('says which parameters are required, with the ones that have a default left out', () => {
		expect(byName('chats_get')?.inputSchema.required).toEqual(['chat'])
		expect(byName('messages_search')?.inputSchema.required).toEqual(['query'])
		expect(byName('chats_lookup')?.inputSchema.required).toEqual(['phone'])
		expect(byName('chats_find')?.inputSchema.required).toEqual(['name'])
		expect(byName('messages_get')?.inputSchema.required).toEqual(['message'])
		expect(byName('chats_list')?.inputSchema.required).toEqual([])
		expect(byName('sync')?.inputSchema.properties).toEqual({})
	})

	it('carries the closed set of a kind, the bounds and the default of a page size, and the bounds of a text', () => {
		expect(properties('chats_list').kind).toMatchObject({ enum: ['dm', 'group', 'newsletter', 'broadcast'] })
		expect(properties('chats_list').limit).toMatchObject({ type: 'integer', minimum: 1, maximum: 200, default: 50 })
		expect(properties('messages_list').limit).toMatchObject({ type: 'integer', minimum: 1, maximum: 200, default: 20 })
		expect(properties('chats_list').unread).toMatchObject({ type: 'boolean', default: false })
		expect(properties('messages_search').query).toMatchObject({ type: 'string', minLength: 1, maxLength: 1000 })
		expect(properties('chats_find').name).toMatchObject({ type: 'string', minLength: 1, maxLength: 200 })
	})

	it('describes what a transform does in words, since the schema says what a caller sends: the phone number and the time of the inbox', () => {
		expect(properties('chats_lookup').phone).toMatchObject({ type: 'string', description: expect.stringMatching(/country code.*leading plus.*7 to 15 digits/) })
		expect(properties('messages_since').since).toMatchObject({ type: 'string', pattern: expect.stringContaining('Z$'), description: expect.stringMatching(/ISO 8601 time in UTC ending in Z.*exist/) })
	})

	it('is refused for a schema that is not an object, so a command that cannot be a tool fails when it is made', () => {
		expect(() => inputSchemaOf('chats.list', v.string())).toThrow('chats.list has no object schema, so it cannot be a tool')
	})

	it('is refused for a schema the converter cannot express, instead of dropping the part it cannot', () => {
		expect(() => inputSchemaOf('chats.list', v.object({ when: v.custom<string>(() => true) }))).toThrow(/custom/)
	})

	it('leaves out a check, whose rule JSON Schema cannot say and the description says in words', () => {
		expect(inputSchemaOf('chats.list', v.object({ when: v.pipe(v.string(), v.description('A day that exists.'), v.check(() => true)) })).properties).toEqual({ when: { type: 'string', description: 'A day that exists.' } })
	})
})

describe('what the words a model reads name', () => {
	const listed = new Set(allTools().map((tool) => tool.definition.name))
	const texts = allTools().map(({ definition }): [string, string, string[]] => {
		const properties = (definition.inputSchema.properties ?? {}) as Record<string, { description?: string }>
		return [definition.name, [definition.description, ...Object.values(properties).map((property) => property.description)].join(' '), Object.keys(properties)]
	})

	it.each([...texts, ['the server\'s instructions', SERVER_INSTRUCTIONS, []] as [string, string, string[]]])('%s names only listed tools, its own parameters and result fields, and no command or route', (_name, text, parameters) => {
		expect(text).not.toMatch(/\b(?:auth|account|chats|messages|contacts|sync)\.[a-z]/) // a command's name, which no client lists
		expect(text).not.toMatch(/\b(?:GET|POST|DELETE)\b|\s\/[a-z]/) // a REST route
		for (const word of text.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? []) expect(listed, word).toContain(word)
		for (const [, word] of text.matchAll(/`([A-Za-z_]+)/g)) expect([...parameters, ...RESULT_NAMES, ...listed], word).toContain(word)
	})
})
