import { describe, expect, it } from 'vitest'
import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import type { Account } from '../../src/account'
import { seedPaired } from '../helpers'
import { seedReadAccount } from './fixture'

describe('rows a read writes, through Account.execute', () => {
	it.each([['unpaired', false], ['paired', true]])('is 0 for every read command on the %s account, the first call included', async (state, paired) => {
		const account = `read-writes-${state}`
		if (paired) await seedPaired(account)
		const k = await seedReadAccount(account)
		const written = await runInDurableObject(env.ACCOUNT.getByName(account), async (instance: Account) => {
			await instance.ready
			const before = instance.sql.counts.written
			const results = [
				await instance.execute('chats.list', {}),
				await instance.execute('chats.get', { chat: k.group }),
				await instance.execute('chats.lookup', { phone: '15550001111' }),
				await instance.execute('messages.list', { chat: k.ann }),
				await instance.execute('messages.search', { query: 'picnic' }),
				await instance.execute('messages.get', { message: k.m.hello }),
				await instance.execute('contacts.list', {}),
				await instance.execute('chats.list', { unread: true }),
				await instance.execute('chats.find', { name: 'ann' }),
				await instance.execute('messages.since', { since: '2025-01-01T00:00:00Z', incoming: true }),
			]
			expect(results.every((result) => result.ok)).toBe(true)
			return instance.sql.counts.written - before
		})
		expect(written).toBe(0)
	})
})
