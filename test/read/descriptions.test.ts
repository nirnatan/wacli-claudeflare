import { describe, expect, it } from 'vitest'
import { commandNamed } from '../../src/commands/registry'

const READS = ['chats.list', 'chats.get', 'chats.lookup', 'messages.list', 'messages.search', 'messages.since', 'messages.get', 'contacts.list'] as const

describe('the descriptions an agent chooses a read command by', () => {
	it.each(READS)('%s says what it returns, how fresh it is and how to refresh it, that ids are reused, and stays short', (name) => {
		const { description } = commandNamed(name)
		expect(description).toMatch(/^[A-Z]/)
		expect(description).toContain('`syncedAt`')
		expect(description).toContain('POST /sync')
		expect(description).toMatch(/reused/)
		expect(description?.length).toBeLessThanOrEqual(700)
	})

	it('says what the ids are for, and what a null group and the order of chats mean', () => {
		expect(commandNamed('chats.list').description).toMatch(/chats\.get.*messages\.list/s)
		expect(commandNamed('chats.list').description).toMatch(/skipped/)
		expect(commandNamed('chats.get').description).toMatch(/`group` is null/)
		expect(commandNamed('messages.list').description).toMatch(/messages\.get/)
	})

	it('says that a list counts reactions and messages.get names who reacted', () => {
		expect(commandNamed('messages.list').description).toMatch(/count per emoji.*names who reacted/s)
		expect(commandNamed('messages.search').description).toMatch(/count per emoji/)
		expect(commandNamed('messages.get').description).toMatch(/who reacted/)
	})
})
