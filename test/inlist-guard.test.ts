import { describe, expect, it } from 'vitest'

const sources = import.meta.glob<string>(['../src/**/*.ts', '!../src/gen/**', '!../src/**/*.generated.ts'], { eager: true, query: '?raw', import: 'default' })

// A Durable Object statement binds at most 100 values, so a list of any size goes through inList.
const HAND_ROLLED_PLACEHOLDERS = [/\.map\(\s*\([^)]*\)\s*=>\s*['"`]\?['"`]\s*\)/, /['"`]\?['"`]\.repeat\(/, /\.fill\(\s*['"`]\?['"`]\s*\)/]

describe('SQL in src/', () => {
	it('scans the source files', () => {
		expect(Object.keys(sources)).toContain('../src/db/sql.ts')
	})

	it('never expands a list into ? placeholders by hand; use inList from src/db/sql.ts', () => {
		const offenders = Object.entries(sources)
			.filter(([, text]) => HAND_ROLLED_PLACEHOLDERS.some((pattern) => pattern.test(text)))
			.map(([path]) => path)
		expect(offenders, 'build IN lists with inList (src/db/sql.ts): one bound JSON parameter instead of one per value').toEqual([])
	})
})
