import { describe, expect, it } from 'vitest'
import { describeError } from '../src/wa/errors'

describe('describeError', () => {
	it('uses the message of an Error', () => {
		expect(describeError(new Error('socket closed'))).toBe('socket closed')
	})

	it('uses the message of a plain object, as Baileys returns for a failed version fetch', () => {
		expect(describeError({ message: 'fetch failed', cause: undefined })).toBe('fetch failed')
	})

	it('falls back to the string form of anything else', () => {
		expect(describeError('boom')).toBe('boom')
		expect(describeError(null)).toBe('null')
		expect(describeError({ message: 7 })).toBe('[object Object]')
	})
})
