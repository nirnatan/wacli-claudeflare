// A search query is split on whitespace by `queryWords` (src/store/search.ts) and each piece goes to FTS5, whose `unicode61 remove_diacritics 2`
// tokenizer reads it. Nothing indexes names, so name matching reads them in JavaScript with `TOKEN` and `fold`, which copy that tokenizer.

export const TOKEN = /[\p{L}\p{N}\p{Co}\p{M}]+/gu // a word as FTS5's unicode61 tokenizer reads it: a combining mark belongs to its letter

/** A word as `remove_diacritics 2` compares it: lower case, and a Latin letter without its accents; other scripts keep their marks, as the index does. */
export const fold = (word: string): string => word.replace(/\p{Script=Latin}[̀-ͯ]*/gu, (letter) => letter.normalize('NFD').replace(/[̀-ͯ]/g, '')).toLowerCase()

export const wordsIn = (text: string): string[] => [...text.matchAll(TOKEN)].map(([token]) => fold(token))
