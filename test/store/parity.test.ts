import { describe, expect, it } from 'vitest'
import { METHODS } from '../../src/store/methods'
import methodsGolden from '../fixtures/store/methods.golden.txt?raw'

describe('store method parity', () => {
	it('lists exactly the exported methods of wacli *store.DB', () => {
		const goMethods = methodsGolden.split('\n').filter((line) => line !== '')
		expect(Object.keys(METHODS).sort()).toEqual([...goMethods].sort())
	})
})
