import type { Row, StoreDb } from './db'
import { NoRowsError } from './errors'
import * as sqlc from './sqlc.generated'
import type { Contact, ContactActionName } from './types'
import { fromUnix, likeContains, nullString, trimSpace } from './util'

const ALIAS = `COALESCE(NULLIF(a.alias,''), '')`
const SYSTEM = `COALESCE(NULLIF(c.system_name,''), '')`
const BEST_NAME = `COALESCE(NULLIF(a.alias,''), NULLIF(c.system_name,''), NULLIF(c.full_name,''), NULLIF(c.push_name,''), NULLIF(c.business_name,''), NULLIF(c.first_name,''), '')`
const ORDER_NAME = `COALESCE(NULLIF(a.alias,''), NULLIF(c.system_name,''), NULLIF(c.full_name,''), NULLIF(c.push_name,''), NULLIF(c.business_name,''), NULLIF(c.first_name,''), c.jid)`
const CONTACT_COLUMNS = `c.jid, COALESCE(c.phone,'') AS phone, ${ALIAS} AS alias, ${SYSTEM} AS system_name, ${BEST_NAME} AS name, c.updated_at`

const contactFromRow = (r: Row): Contact => ({
	jid: r.string('jid'),
	phone: r.string('phone'),
	name: r.string('name'),
	alias: r.string('alias'),
	systemName: r.string('system_name'),
	tags: null,
	updatedAt: fromUnix(r.int('updated_at')),
})

export function searchContacts(db: StoreDb, query: string, limitArg: number): Contact[] {
	if (trimSpace(query) === '') throw new Error('query is required')
	const limit = limitArg <= 0 ? 50 : limitArg
	const needle = likeContains(query)
	const sql = `
		SELECT ${CONTACT_COLUMNS}
		FROM contacts c
		LEFT JOIN contact_aliases a ON a.jid = c.jid
		WHERE LOWER(COALESCE(a.alias,'')) LIKE LOWER(?) ESCAPE '\\'
		   OR LOWER(COALESCE(c.system_name,'')) LIKE LOWER(?) ESCAPE '\\'
		   OR LOWER(COALESCE(c.full_name,'')) LIKE LOWER(?) ESCAPE '\\'
		   OR LOWER(COALESCE(c.push_name,'')) LIKE LOWER(?) ESCAPE '\\'
		   OR LOWER(COALESCE(c.first_name,'')) LIKE LOWER(?) ESCAPE '\\'
		   OR LOWER(COALESCE(c.business_name,'')) LIKE LOWER(?) ESCAPE '\\'
		   OR LOWER(COALESCE(c.phone,'')) LIKE LOWER(?) ESCAPE '\\'
		   OR LOWER(c.jid) LIKE LOWER(?) ESCAPE '\\'
		ORDER BY ${ORDER_NAME}
		LIMIT ?`
	return db.query(sql, [needle, needle, needle, needle, needle, needle, needle, needle, limit], contactFromRow)
}

export function listContacts(db: StoreDb, limitArg: number): Contact[] {
	const limit = limitArg <= 0 ? 100000 : limitArg
	return db.query(
		`SELECT ${CONTACT_COLUMNS} FROM contacts c LEFT JOIN contact_aliases a ON a.jid = c.jid ORDER BY ${ORDER_NAME} LIMIT ?`,
		[limit],
		contactFromRow,
	)
}

export function getContact(db: StoreDb, jid: string): Contact {
	const contact = db.queryOne(`SELECT ${CONTACT_COLUMNS} FROM contacts c LEFT JOIN contact_aliases a ON a.jid = c.jid WHERE c.jid = ?`, [jid], contactFromRow)
	if (contact === undefined) throw new NoRowsError()
	return { ...contact, tags: listTags(db, jid) }
}

export function setSystemName(db: StoreDb, jidArg: string, systemNameArg: string): void {
	const jid = trimSpace(jidArg)
	const systemName = trimSpace(systemNameArg)
	if (jid === '') throw new Error('jid is required')
	if (systemName === '') throw new Error('system name is required')
	const changed = db.run(sqlc.SetSystemName, nullString(systemName), db.nowUnix(), jid)
	if (changed === 0) throw new Error(`contact not found: ${jid}`)
}

export function clearAllSystemNames(db: StoreDb): number {
	return db.run("UPDATE contacts SET system_name = NULL, updated_at = ? WHERE system_name IS NOT NULL AND system_name != ''", db.nowUnix())
}

export function countSystemNames(db: StoreDb): number {
	return db.queryOne("SELECT COUNT(1) AS n FROM contacts WHERE system_name IS NOT NULL AND system_name != ''", [], (r) => r.int('n')) ?? 0
}

export function listTags(db: StoreDb, jid: string): string[] {
	return db.query(sqlc.ListTags, [jid], (r) => r.string('tag'))
}

export function listContactAliases(db: StoreDb): Map<string, string> {
	const aliases = new Map<string, string>()
	for (const [jid, alias] of db.query('SELECT jid, alias FROM contact_aliases', [], (r): [string, string] => [r.string('jid'), r.string('alias')])) aliases.set(jid, alias)
	return aliases
}

export function upsertContact(db: StoreDb, jid: string, phone: string, pushName: string, fullName: string, firstName: string, businessName: string): void {
	db.run(
		sqlc.UpsertContact,
		jid,
		nullString(phone),
		nullString(pushName),
		nullString(fullName),
		nullString(firstName),
		nullString(businessName),
		db.nowUnix(),
	)
}

function setContactActionName(db: StoreDb, name: ContactActionName, now: number): void {
	if (name.fullName === '' && name.firstName === '') {
		db.run(sqlc.ClearContactActionName, now, name.jid)
		return
	}
	db.run(
		sqlc.SetContactActionName,
		name.jid,
		nullString(name.phone),
		nullString(name.fullName),
		nullString(name.firstName),
		now,
	)
}

export function setContactActionNames(db: StoreDb, names: ContactActionName[] | null): void {
	if (names === null || names.length === 0) return
	db.transaction(() => {
		const now = db.nowUnix()
		for (const name of names) setContactActionName(db, name, now)
	})
}

function updateContactMetadata(db: StoreDb, jids: string[] | null, update: (jid: string) => void): void {
	if (jids === null || jids.length === 0) throw new Error('at least one contact JID is required')
	db.transaction(() => {
		for (const jid of jids) update(jid)
	})
}

export function setAlias(db: StoreDb, jids: string[] | null, aliasArg: string): void {
	const alias = trimSpace(aliasArg)
	if (alias === '') throw new Error('alias is required')
	updateContactMetadata(db, jids, (jid) =>
		db.run(
			sqlc.SetAlias,
			jid,
			alias,
			db.nowUnix(),
		),
	)
}

export function removeAlias(db: StoreDb, jids: string[] | null): void {
	updateContactMetadata(db, jids, (jid) => db.run(sqlc.RemoveAlias, jid))
}

export function addTag(db: StoreDb, jids: string[] | null, tagArg: string): void {
	const tag = trimSpace(tagArg)
	if (tag === '') throw new Error('tag is required')
	updateContactMetadata(db, jids, (jid) =>
		db.run(
			sqlc.AddTag,
			jid,
			tag,
			db.nowUnix(),
		),
	)
}

export function removeTag(db: StoreDb, jids: string[] | null, tag: string): void {
	updateContactMetadata(db, jids, (jid) => db.run(sqlc.RemoveTag, jid, tag))
}
