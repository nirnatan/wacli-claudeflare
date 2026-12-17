import { describe, expect, it } from 'vitest'
import { FREE_ATTEMPTS, MAX_WAIT_MS, Throttle } from '../src/throttle'

describe('the password throttle', () => {
	it('lets the first attempts through at once and counts each', () => {
		const throttle = new Throttle()
		for (let i = 0; i < FREE_ATTEMPTS - 1; i++) expect(throttle.begin(0), `attempt ${i + 1}`).toBe(0)
	})

	it('makes each attempt after the free ones wait twice as long as the one before, up to the cap', () => {
		const throttle = new Throttle()
		let now = 1_000_000
		const waits: number[] = []
		for (let attempt = 1; attempt <= 12; attempt++) {
			expect(throttle.begin(now), `attempt ${attempt}`).toBe(0) // always asked exactly when the last wait ended
			if (attempt < FREE_ATTEMPTS) continue
			const wait = throttle.begin(now) // asking again at once is refused with what is left, and is not counted
			waits.push(wait)
			now += wait * 1000
		}
		expect(waits).toEqual([1, 2, 4, 8, 16, 30, 30, 30])
	})

	it('does not count an attempt it refuses, so the wait never passes the cap however many arrive', () => {
		const throttle = new Throttle()
		let last = 0
		for (let i = 0; i < FREE_ATTEMPTS + 5; i++) {
			expect(throttle.begin(last)).toBe(0)
			last += MAX_WAIT_MS
		}
		last -= MAX_WAIT_MS
		for (let i = 0; i < 10_000; i++) expect(throttle.begin(last + 1)).toBe(30) // 10,000 refusals inside the window
		expect(throttle.begin(last + MAX_WAIT_MS - 1)).toBe(1)
		expect(throttle.begin(last + MAX_WAIT_MS)).toBe(0) // the window ended 30 seconds after the last counted attempt
	})

	it('counts attempts that arrive together before any of them finishes', () => {
		const throttle = new Throttle()
		const results = Array.from({ length: 50 }, () => throttle.begin(0))
		expect(results.filter((wait) => wait === 0)).toHaveLength(FREE_ATTEMPTS) // the sixth finds the first wait already set
	})

	it('forgets everything on a success', () => {
		const throttle = new Throttle()
		for (let i = 0; i < FREE_ATTEMPTS; i++) throttle.begin(0)
		expect(throttle.begin(0)).toBeGreaterThan(0)
		throttle.succeed()
		expect(throttle.begin(0)).toBe(0)
	})
})
