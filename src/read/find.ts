import { isLidUser, isPnUser } from 'baileys'
import type { Sql } from '../db/sql'
import { chatNames } from '../store/chats'
import { allContacts } from '../store/contacts'
import { chatKey } from '../store/ids'
import type { ChatName, ContactRow } from '../store/types'
import { storedOtherForm } from '../wa/auth-store'
import { chatView } from './chats'
import { bestName } from './names'
import type { ChatsFindResult, PersonMatch } from './types'
import { wordsIn } from './words'

/** The most words of a name searched for; the rest are not read. */
export const MAX_NAME_WORDS = 8

/** One person: the contact rows held for them, one or the two of a split, and their one-to-one chat if there is one. */
interface Person {
	rows: ContactRow[]
	chat: ChatName | null
}

const formsOf = (...jids: (string | null)[]): string[] => [...new Set(jids.filter((jid) => jid !== null))]

/** Whether every word given starts a word of the name: `dan` finds `Dana Levi` and `levi dana`, and `ann` does not find `Joanne`. */
const matches = (words: readonly string[], name: string): boolean => {
	const have = wordsIn(name)
	return words.every((word) => have.some((candidate) => candidate.startsWith(word)))
}

/** The names a person is found by, the owner's saved names first: anyone can give WhatsApp any name, so only a saved one ranks first. */
const namesOf = ({ rows, chat }: Person): { name: string; saved: boolean }[] => [
	...rows.flatMap(({ savedName }) => (savedName ? [{ name: savedName, saved: true }] : [])),
	...[chat?.name, ...rows.flatMap((row) => [row.verifiedName, row.pushName])].flatMap((name) => (name ? [{ name, saved: false }] : [])),
]

const personView = ({ rows, chat }: Person, matchedName: string): PersonMatch => {
	const forms = formsOf(...rows.flatMap((row) => [row.pn, row.lid]), ...(chat ? [chat.jid, chat.altJid] : []))
	const name = bestName(rows) ?? matchedName // with no name on a row, the chat's name is the one that matched
	return { pn: forms.find(isPnUser) ?? null, lid: forms.find(isLidUser) ?? null, name, chat: chat && chatKey(chat.id), ...(matchedName === name ? {} : { matchedName }) }
}

/**
 * The people and the groups with every word of `name` at the start of a word of one of their names, case and accents ignored. A person is a
 * one-to-one chat with the contact rows under its JIDs, or contact rows no chat holds; two rows of a split are one person, joined by the chat or, for
 * a matching row with one form, by the mapping Baileys keeps. Reads every chat and every contact once, and one mapping row for each such row.
 */
export function findByName(sql: Sql, name: string, limit: number): ChatsFindResult {
	const words = wordsIn(name).slice(0, MAX_NAME_WORDS)
	if (words.length === 0) return { people: [], groups: [] }
	const chats = chatNames(sql)
	const contacts = allContacts(sql)
	const contactOf = new Map<string, ContactRow>()
	for (const row of contacts) for (const form of formsOf(row.lid, row.pn)) contactOf.set(form, row)
	const personOf = new Map<string, Person>()
	const placed = new Set<ContactRow>()
	const people: Person[] = []
	const hold = (person: Person, rows: readonly ContactRow[], forms: readonly string[]) => {
		for (const form of forms) personOf.set(form, person)
		for (const row of rows) placed.add(row)
	}
	const add = (person: Person, forms: readonly string[]) => {
		people.push(person)
		hold(person, person.rows, forms)
	}
	for (const chat of chats) {
		if (chat.kind !== 'dm') continue
		const rows = [...new Set(formsOf(chat.jid, chat.altJid).flatMap((form) => contactOf.get(form) ?? []))]
		const forms = formsOf(chat.jid, chat.altJid, ...rows.flatMap((row) => [row.lid, row.pn]))
		if (!forms.some((form) => personOf.has(form))) add({ rows, chat }, forms) // else an older chat of a person met in a newer one
	}
	for (const row of contacts) {
		if (placed.has(row) || !namesOf({ rows: [row], chat: null }).some((found) => matches(words, found.name))) continue
		const only = row.lid === null ? row.pn : row.pn === null ? row.lid : null // a row with both forms has no partner to find
		const other = only === null ? null : storedOtherForm(sql, only)
		const holder = other === null ? undefined : personOf.get(other)
		if (holder) {
			holder.rows.push(row)
			hold(holder, [row], formsOf(row.lid, row.pn))
			continue
		}
		const partner = other === null ? undefined : contactOf.get(other)
		const rows = partner && !placed.has(partner) ? [row, partner].sort((x, y) => x.id - y.id) : [row] // in stored order, so the name shown does not depend on which row matched
		add({ rows, chat: null }, formsOf(...rows.flatMap((held) => [held.lid, held.pn])))
	}
	const found = people.flatMap((person) => {
		const hit = namesOf(person).find((candidate) => matches(words, candidate.name))
		return hit ? [{ person, hit, at: person.chat?.lastMessageAt ?? -1 }] : []
	})
	found.sort((a, b) => Number(b.hit.saved) - Number(a.hit.saved) || b.at - a.at) // stable: chats newest first, then contacts as stored
	return {
		people: found.slice(0, limit).map(({ person, hit }) => personView(person, hit.name)),
		groups: chats.filter((chat) => chat.kind === 'group' && chat.name !== null && matches(words, chat.name)).slice(0, limit).map((chat) => chatView(chat, chat.name)),
	}
}
