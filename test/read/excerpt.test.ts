import { describe, expect, it } from 'vitest'
import { clip, EXCERPT_LENGTH, excerptOf, QUOTE_LENGTH, wordsOf } from '../../src/read/messages'

const excerpt = (text: string, words: string[]) => excerptOf(text, words) as { text: string; isExcerpt: boolean } // a text in, a text out

const filler = (length: number, unit = 'lorem ipsum dolor ') => unit.repeat(Math.ceil(length / unit.length)).slice(0, length)

describe('clip', () => {
	it('keeps a text that fits and cuts one that does not, with an ellipsis', () => {
		expect(clip('short', QUOTE_LENGTH)).toBe('short')
		expect(clip('abcdef', 3)).toBe('abc…')
	})

	it('never leaves half of a surrogate pair at the cut', () => {
		expect(clip('ab😀cd', 3)).toBe('ab…') // the cut would fall inside the emoji
		expect(clip('ab😀cd', 4)).toBe('ab😀…')
	})
})

describe('excerptOf', () => {
	it('has nothing to cut in a message with no text', () => {
		expect(excerptOf(null, ['lorem'])).toEqual({ isExcerpt: false })
	})

	it('keeps a text of the excerpt length whole', () => {
		const text = filler(EXCERPT_LENGTH)
		expect(excerpt(text, ['lorem'])).toEqual({ text, isExcerpt: false })
	})

	it('cuts a long text around the first word found, 80 characters before it, and marks both ends', () => {
		const text = `${filler(500)}NEEDLE ${filler(500)}`
		const { text: cut, isExcerpt } = excerpt(text, ['zzz', 'needle'])
		expect(isExcerpt).toBe(true)
		expect(cut.startsWith('…')).toBe(true)
		expect(cut.endsWith('…')).toBe(true)
		expect(cut.indexOf('NEEDLE')).toBe(1 + 80) // the ellipsis, then 80 characters of lead
		expect(cut.length).toBe(1 + EXCERPT_LENGTH + 1)
	})

	it('starts at the beginning when the word is near it, and has no leading ellipsis', () => {
		const { text } = excerpt(`short lead needle ${filler(600)}`, ['needle'])
		expect(text.startsWith('short lead needle')).toBe(true)
		expect(text.endsWith('…')).toBe(true)
	})

	it('ends without an ellipsis when the cut reaches the end of the text', () => {
		const text = `${filler(600)}needle end`
		expect(excerpt(text, ['needle']).text.endsWith('needle end')).toBe(true)
	})

	it('starts at the beginning when no word is found (the text matched on another spelling)', () => {
		const text = filler(600)
		expect(excerpt(text, ['absent']).text).toBe(`${text.slice(0, EXCERPT_LENGTH)}…`)
	})

	it('starts at the beginning when lowercasing changed the length, since the positions would not line up', () => {
		const text = `İ${filler(600)}needle`
		expect('İ'.toLowerCase().length).toBe(2)
		expect(excerpt(text, ['needle']).text.startsWith('İ')).toBe(true)
	})

	it.each([
		[0, ''],
		[1, ''],
		[0, 'x'],
		[1, 'x'],
		[0, 'xx'],
	])('does not split a surrogate pair at either end, whatever its alignment (%i characters of lead, %j before the word)', (lead, gap) => {
		const text = `${'x'.repeat(lead)}${'😀'.repeat(200)}${gap}needle${'😀'.repeat(200)}`
		const { text: cut } = excerpt(text, ['needle'])
		expect(cut).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/) // no lone half
		expect(cut).toContain('needle')
	})

	it.each([0, 1])('does not split a pair where it cuts a text with no word found (%i characters of lead)', (lead) => {
		const text = `${'x'.repeat(lead)}${'😀'.repeat(400)}`
		expect(excerpt(text, ['absent']).text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/)
	})
})

describe('wordsOf', () => {
	it('reads the words FTS5 reads, without their punctuation', () => {
		expect(wordsOf('"hello," (world) -- !!!')).toEqual(['hello', 'world'])
		expect(wordsOf('')).toEqual([])
	})
})
