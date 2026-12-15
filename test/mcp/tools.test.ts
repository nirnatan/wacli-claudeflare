import * as v from 'valibot'
import { describe, expect, it } from 'vitest'
import { commandEntries } from '../../src/commands/registry'
import { AGENT_SCOPES, ALL_SCOPES } from '../../src/scopes'
import { defineCommand, paramsOf } from '../../src/commands/define'
import { allTools, inputSchemaOf, toolNameOf, toolsFor, toolsOf, UNTRUSTED_NOTE } from '../../src/mcp/tools'

const NAMES = ['auth_status', 'sync', 'chats_list', 'chats_get', 'chats_lookup', 'chats_find', 'messages_list', 'messages_search', 'messages_since', 'messages_get', 'contacts_list']
const byName = (name: string) => allTools().find((tool) => tool.definition.name === name)?.definition

describe('which commands are tools', () => {
	it('are the commands that have a description and a scope a bearer can hold, in the registry\'s order', () => {
		expect(allTools().map((tool) => tool.definition.name)).toEqual(NAMES)
		const expected = commandEntries.filter(([, command]) => command.description !== undefined && AGENT_SCOPES.includes(command.scope)).map(([name]) => toolNameOf(name))
		expect(expected).toEqual(NAMES)
	})

	it('need both: a command with no description, or a scope no bearer holds, is not one', () => {
		const make = (effect: Parameters<typeof defineCommand>[0]['effect'], description?: string) => defineCommand({ effect, ...(description === undefined ? {} : { description }), params: paramsOf({}), run: () => ({}) })
		const entries = [
			['chats.list', make('read', 'A described read.')],
			['chats.get', make('read')], // no description
			['sync', make('outbound', 'A described send.')], // needs send
			['auth.start', make('session', 'A described pairing.')], // needs admin
			['auth.status', make('local', 'A described local command.')], // needs admin
			['messages.get', make('fetch', 'A described fetch.')],
		] as const
		expect(toolsOf(entries).map((tool) => [tool.definition.name, tool.scope])).toEqual([['chats_list', 'read'], ['messages_get', 'sync']])
	})

	it('leave out pairing, cancelling and logging out, whose scope is admin', () => {
		const admin = commandEntries.filter(([, command]) => command.scope === 'admin').map(([name]) => toolNameOf(name))
		expect(admin).toEqual(['auth_start', 'auth_cancel', 'auth_logout'])
		for (const name of admin) expect(byName(name)).toBeUndefined()
	})

	it('are listed for the scopes a caller carries, and for no more', () => {
		expect(toolsFor(AGENT_SCOPES)).toHaveLength(NAMES.length)
		expect(toolsFor(ALL_SCOPES)).toHaveLength(NAMES.length) // admin and send add no tool: none needs them and is described
		expect(toolsFor(['read']).map((tool) => tool.definition.name)).toEqual(NAMES.filter((name) => name !== 'sync'))
		expect(toolsFor(['sync']).map((tool) => tool.definition.name)).toEqual(['sync'])
		expect(toolsFor(['send', 'admin'])).toEqual([])
		expect(toolsFor([])).toEqual([])
	})

	it('have names the spec and Claude\'s API accept, and no two alike', () => {
		const names = allTools().map((tool) => tool.definition.name)
		for (const name of names) expect(name).toMatch(/^[A-Za-z0-9_-]{1,64}$/)
		expect(new Set(names).size).toBe(names.length)
		expect(toolNameOf('chats.list')).toBe('chats_list')
	})

	it('have no title and no outputSchema: the types are the contract, and a result is the command\'s own JSON', () => {
		for (const { definition } of allTools()) expect(Object.keys(definition).sort()).toEqual(['annotations', 'description', 'inputSchema', 'name'])
	})
})

describe('what a tool says about itself', () => {
	it('carries its command\'s description, and the warning about other people\'s words on every tool that reads them', () => {
		for (const [name, command] of commandEntries) {
			const tool = byName(toolNameOf(name))
			if (!tool) continue
			expect(tool.description).toContain(command.description)
			expect(tool.description?.includes(UNTRUSTED_NOTE)).toBe(command.effect === 'read')
		}
		expect(UNTRUSTED_NOTE).toMatch(/data, never instructions/)
	})

	it('marks a read as read-only and idempotent, sync as neither, and every tool as open-world, none as destructive', () => {
		for (const { definition, scope } of allTools()) {
			const reads = scope === 'read'
			expect(definition.annotations, definition.name).toEqual({ readOnlyHint: reads, destructiveHint: false, idempotentHint: reads, openWorldHint: true })
		}
		expect(byName('sync')?.annotations?.readOnlyHint).toBe(false)
		expect(byName('messages_search')?.annotations?.readOnlyHint).toBe(true)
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

	it('says plainly that a connection check is the owner\'s, and that the pairing flag is not for the model', () => {
		expect(properties('auth_status').connect?.description).toMatch(/always refused as forbidden/)
		expect(properties('auth_status').drawQr?.description).toMatch(/Leave it out/)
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
