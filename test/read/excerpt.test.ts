import { describe, expect, it } from 'vitest'
import { clip, cutText, QUOTE_LENGTH, TEXT_BOUND, wordsOf } from '../../src/read/messages'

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

describe('cutText in a list', () => {
	it('keeps a text of the bound whole, with no flag', () => {
		const text = filler(TEXT_BOUND)
		expect(cutText(text, null)).toEqual({ text })
	})

	it('cuts a longer text from its start, marks the cut end, and flags it', () => {
		const text = filler(TEXT_BOUND + 1)
		expect(cutText(text, null)).toEqual({ text: `${text.slice(0, TEXT_BOUND)}…`, isExcerpt: true })
	})

	it('has nothing to cut in a message with no text', () => {
		expect(cutText(null, null)).toEqual({})
		expect(cutText(null, ['lorem'])).toEqual({})
	})
})

describe('cutText in a search', () => {
	it('keeps a text of the bound whole', () => {
		const text = filler(TEXT_BOUND)
		expect(cutText(text, ['lorem'])).toEqual({ text })
	})

	it('centres the cut on the first word found, and marks both ends', () => {
		const text = `${filler(3_000)}NEEDLE ${filler(3_000)}`
		const { text: cut, isExcerpt } = cutText(text, ['zzz', 'needle'])
		expect(isExcerpt).toBe(true)
		expect(cut?.startsWith('…')).toBe(true)
		expect(cut?.endsWith('…')).toBe(true)
		expect(cut?.length).toBe(1 + TEXT_BOUND + 1)
		const at = cut?.indexOf('NEEDLE') ?? -1
		expect(Math.abs(at + 3 - (1 + TEXT_BOUND / 2))).toBeLessThanOrEqual(1) // the word's middle sits at the middle of the window
	})

	it('centres on the word that comes first in the text, whatever the order of the query', () => {
		const text = `${filler(3_000)}BETA ${filler(1_500)}ALPHA ${filler(3_000)}`
		const { text: cut } = cutText(text, ['alpha', 'beta'])
		expect(Math.abs((cut?.indexOf('BETA') ?? -1) + 2 - (1 + TEXT_BOUND / 2))).toBeLessThanOrEqual(1)
	})

	it('starts at the beginning when the word is near it, and has no leading ellipsis', () => {
		const { text } = cutText(`short lead needle ${filler(3_000)}`, ['needle'])
		expect(text?.startsWith('short lead needle')).toBe(true)
		expect(text?.endsWith('…')).toBe(true)
	})

	it('ends at the end when the word is near it, with no trailing ellipsis', () => {
		const text = `${filler(3_000)}needle end`
		const { text: cut } = cutText(text, ['needle'])
		expect(cut).toBe(`…${text.slice(-TEXT_BOUND)}`)
	})

	it('starts at the beginning when no word is found (the text matched on another spelling)', () => {
		const text = filler(3_000)
		expect(cutText(text, ['absent'])).toEqual({ text: `${text.slice(0, TEXT_BOUND)}…`, isExcerpt: true })
	})

	/** Where the middle of `word` sits in the cut, against the middle of the window: within one character when the cut is centred on it. */
	const offCentre = (cut: string | undefined, word: string) => Math.abs((cut?.indexOf(word) ?? -1) + Math.floor(word.length / 2) - (1 + TEXT_BOUND / 2))

	it.each([
		['a word that is part of a longer one at the start', `This ${filler(3_000)} needle is ${filler(3_000)}`, ['is', 'needle'], ' needle is '],
		['a word inside another word', `start ${filler(3_000)} art ${filler(3_000)}`, ['art'], ' art '],
		['a word written with an accent the index ignores', `${filler(3_000)} café ${filler(3_000)}`, ['cafe'], ' café '],
		['a word whose accent is a separate mark', `${filler(3_000)} cafe\u0301 ${filler(3_000)}`, ['CAFÉ'], ' cafe\u0301 '],
		['a capital whose lower case is longer, before the match', `${'İ '.repeat(800)}${filler(2_000)} needle ${filler(3_000)}`, ['needle'], ' needle '],
		['a Hebrew word that also ends a longer one', `המחט ${'שלום עולם '.repeat(300)} מחט ${'שלום עולם '.repeat(300)}`, ['מחט'], ' מחט '],
	])('centres on the whole word as the index matched it, not %s', (_what, text, words, word) => {
		const { text: cut, isExcerpt } = cutText(text, words)
		expect(isExcerpt).toBe(true)
		expect(cut).toContain(word)
		expect(offCentre(cut, word)).toBeLessThanOrEqual(1)
	})

	it('centres on a match far beyond the first window', () => {
		const text = `${filler(5_000)} needle ${filler(5_000)}`
		const { text: cut } = cutText(text, ['needle'])
		expect(offCentre(cut, ' needle ')).toBeLessThanOrEqual(1)
	})

	it('folds a Latin letter as the index does, and leaves the marks of other scripts alone', () => {
		expect(cutText(`${filler(3_000)} İstanbul ${filler(3_000)}`, ['istanbul']).text).toContain('İstanbul')
		expect(cutText(`${filler(3_000)} ά ${filler(3_000)}`, ['α']).text?.startsWith('lorem')).toBe(true) // the index keeps a Greek accent, so α never matched ά
	})

	it.each([
		[0, ''],
		[1, ''],
		[0, '!'],
		[1, '!'],
		[0, '!!'], // punctuation, so the word stays a word of its own
	])('does not split a surrogate pair at either end, whatever its alignment (%i characters of lead, %j before the word)', (lead, gap) => {
		const text = `${'x'.repeat(lead)}${'😀'.repeat(1_200)}${gap}needle${'😀'.repeat(1_200)}`
		const { text: cut } = cutText(text, ['needle'])
		expect(cut).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/) // no lone half
		expect(cut).toContain('needle')
	})

	it.each([0, 1])('does not split a pair where it cuts a text with no word found (%i characters of lead)', (lead) => {
		const text = `${'x'.repeat(lead)}${'😀'.repeat(2_400)}`
		expect(cutText(text, ['absent']).text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/)
	})
})

describe('wordsOf', () => {
	it('reads the words FTS5 reads, without their punctuation', () => {
		expect(wordsOf('"hello," (world) -- !!!')).toEqual(['hello', 'world'])
		expect(wordsOf('cafe\u0301 e-mail')).toEqual(['cafe\u0301', 'e', 'mail']) // a combining mark is part of its word
		expect(wordsOf('')).toEqual([])
	})
})
