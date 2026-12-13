import { describe, expect, it } from 'vitest'

const sources = import.meta.glob<string>('../../src/store/*.ts', { eager: true, query: '?raw', import: 'default' })

// A Durable Object statement binds at most 100 values, so a list of any size goes through inList.
const HAND_ROLLED_PLACEHOLDERS = [/\.map\(\s*\([^)]*\)\s*=>\s*['"`]\?['"`]\s*\)/, /['"`]\?['"`]\.repeat\(/, /\.fill\(\s*['"`]\?['"`]\s*\)/]

describe('store SQL', () => {
	it('never expands a list into ? placeholders by hand; use inList from db.ts', () => {
		const offenders = Object.entries(sources)
			.filter(([path]) => !path.endsWith('.generated.ts'))
			.filter(([, text]) => HAND_ROLLED_PLACEHOLDERS.some((pattern) => pattern.test(text)))
			.map(([path]) => path)
		expect(offenders, 'build IN lists with inList (src/store/db.ts): one bound JSON parameter instead of one per value').toEqual([])
	})
})
