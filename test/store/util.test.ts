import { describe, expect, it } from 'vitest'
import { goQuote, withZero } from '../../src/store/util'

describe('withZero', () => {
	it('keeps the zero value for a field that is omitted or explicitly undefined', () => {
		expect(withZero({ limit: 5, query: 'q' }, { limit: undefined })).toEqual({ limit: 5, query: 'q' })
	})

	it('takes every field the caller set, including falsy ones', () => {
		expect(withZero({ limit: 5, query: 'q' }, { limit: 0, query: '' })).toEqual({ limit: 0, query: '' })
	})
})

describe('goQuote', () => {
	it('escapes control characters and leaves astral characters alone', () => {
		expect(goQuote('😀\x01\x7f"')).toBe('"😀\\x01\\x7f\\""')
	})
})
