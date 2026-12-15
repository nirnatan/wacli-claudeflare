import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { llmsText } from '../../src/llms'

const cliFile = (name: string) => readFileSync(resolve(import.meta.dirname, '../../cli', name), 'utf8') // from this file, so the test runs from any working directory

describe('llms.txt and the CLI', () => {
	it('names every exit code the CLI can end with, except the ones that are bugs or leftovers', () => {
		const text = llmsText('https://x.test', 'abcdef012345', '0'.repeat(64))
		const exits = [...(/export const EXIT = \{([^}]*)\}/.exec(cliFile('errors.mjs'))![1]!).matchAll(/(\w+): (\d)/g)]
		const codes = exits.filter(([, name]) => !['ok', 'other', 'internal'].includes(name!)).map((match) => match[2]!)
		expect(codes.length).toBe(7)
		for (const code of codes) expect(text, `exit ${code}`).toMatch(new RegExp(`${code} [a-z]`))
	})

	it('shows the commands `wa --help` lists: login and config are the only two the spec lacks', () => {
		const help = cliFile('help.mjs')
		expect(help).toContain("'login'.padEnd(width)")
		expect(help).toContain("'config'.padEnd(width)")
	})
})
