import { describe, expect, it } from 'vitest'
import { isoTime, isoTimeOrNull } from '../../src/read/time'

describe('isoTime and isoTimeOrNull', () => {
	it('writes milliseconds as ISO 8601 in UTC', () => {
		expect(isoTime(1_765_584_000_000)).toBe('2025-12-13T00:00:00.000Z')
		expect(isoTimeOrNull(0)).toBe('1970-01-01T00:00:00.000Z')
		expect(isoTimeOrNull(8.64e15)).toBe('+275760-09-13T00:00:00.000Z')
	})

	it('is null for no time and for one no date can hold, rather than throwing for the whole page', () => {
		expect(isoTimeOrNull(null)).toBeNull()
		expect(isoTimeOrNull(9e15)).toBeNull()
		expect(isoTimeOrNull(-9e15)).toBeNull()
		expect(isoTimeOrNull(Number.NaN)).toBeNull()
	})
})
