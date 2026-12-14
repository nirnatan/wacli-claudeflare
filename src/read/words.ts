export const TOKEN = /[\p{L}\p{N}\p{Co}\p{M}]+/gu // a word as FTS5's unicode61 tokenizer reads it: a combining mark belongs to its letter

/** A word as `remove_diacritics 2` compares it: lower case, and a Latin letter without its accents; other scripts keep their marks, as the index does. */
export const fold = (word: string): string => word.replace(/\p{Script=Latin}[\u0300-\u036f]*/gu, (letter) => letter.normalize('NFD').replace(/[\u0300-\u036f]/g, '')).toLowerCase()

/** The words of a name or a query as the index would read them: folded, in order. A name is matched by these, so `Zoë` is found by `zoe`. */
export const wordsIn = (text: string): string[] => [...text.matchAll(TOKEN)].map(([token]) => fold(token))
