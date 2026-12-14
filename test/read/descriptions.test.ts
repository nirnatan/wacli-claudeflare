import { describe, expect, it } from 'vitest'
import { commandNamed } from '../../src/commands/registry'

const READS = ['chats.list', 'chats.get', 'chats.lookup', 'chats.find', 'messages.list', 'messages.search', 'messages.since', 'messages.get', 'contacts.list'] as const

describe('the descriptions an agent chooses a read command by', () => {
	it.each(READS)('%s says what it returns, how fresh it is and how to refresh it, that ids are reused, and stays short', (name) => {
		const { description } = commandNamed(name)
		expect(description).toMatch(/^[A-Z]/)
		expect(description).toContain('`syncedAt`')
		expect(description).toContain('POST /sync')
		expect(description).toMatch(/reused/)
		expect(description?.length).toBeLessThanOrEqual(1_000) // the inbox needs its window and paging rules, and find its rule against picking one of several people
	})

	it('says what the ids are for, and what a null group and the order of chats mean', () => {
		expect(commandNamed('chats.list').description).toMatch(/chats\.get.*messages\.list/s)
		expect(commandNamed('chats.list').description).toMatch(/skipped/)
		expect(commandNamed('chats.get').description).toMatch(/`group` is null/)
		expect(commandNamed('messages.list').description).toMatch(/messages\.get/)
	})

	it('tells an agent how to ask for what is new without losing or repeating a message, and never to pick one of several people', () => {
		expect(commandNamed('messages.since').description).toMatch(/earlier than that call by more than the sync interval and drop the ids you have seen/)
		expect(commandNamed('messages.since').description).toMatch(/empty page with a `nextCursor` means keep going/)
		expect(commandNamed('chats.find').description).toMatch(/never pick/)
	})

	it('says what the inbox lists with no window, that `after` misses a message stored later with an older time, and how `limit` caps a search by name', () => {
		expect(commandNamed('messages.since').description).toMatch(/With neither `since` nor `after` it lists the newest messages/)
		expect(commandNamed('messages.since').description).toMatch(/stored later with an older time is not found by it: keep a margin with `since`/)
		expect(commandNamed('chats.find').description).toMatch(/caps `people` and `groups` each/)
	})

	it('says that a list counts reactions and messages.get names who reacted', () => {
		expect(commandNamed('messages.list').description).toMatch(/count per emoji.*names who reacted/s)
		expect(commandNamed('messages.search').description).toMatch(/count per emoji/)
		expect(commandNamed('messages.get').description).toMatch(/who reacted/)
	})
})
