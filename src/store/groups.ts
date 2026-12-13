import type { Row, StoreDb } from './db'
import type { Group, GroupParticipant } from './types'
import { boolToInt, daysAgoUnix, fromUnix, likeContains, nullString, trimSpace, unixOf } from './util'

const GROUP_REQUIRED = 'group JID is required'

const UPSERT_GROUP = `INSERT INTO groups(jid, name, owner_jid, created_ts, left_at, updated_at)
VALUES (?, ?, ?, ?, NULL, ?)
ON CONFLICT(jid) DO UPDATE SET
    name=COALESCE(NULLIF(excluded.name,''), groups.name),
    owner_jid=COALESCE(NULLIF(excluded.owner_jid,''), groups.owner_jid),
    created_ts=COALESCE(NULLIF(excluded.created_ts,0), groups.created_ts),
    left_at=NULL,
    updated_at=excluded.updated_at`

const UPSERT_GROUP_WITH_HIERARCHY = `INSERT INTO groups(jid, name, owner_jid, created_ts, is_parent, linked_parent_jid, left_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
ON CONFLICT(jid) DO UPDATE SET
    name=COALESCE(NULLIF(excluded.name,''), groups.name),
    owner_jid=COALESCE(NULLIF(excluded.owner_jid,''), groups.owner_jid),
    created_ts=COALESCE(NULLIF(excluded.created_ts,0), groups.created_ts),
    is_parent=excluded.is_parent,
    linked_parent_jid=excluded.linked_parent_jid,
    left_at=NULL,
    updated_at=excluded.updated_at`

const GROUP_SELECT = `SELECT jid, COALESCE(name,'') AS name, COALESCE(owner_jid,'') AS owner_jid, is_parent, COALESCE(linked_parent_jid,'') AS linked_parent_jid, COALESCE(created_ts,0) AS created_ts, COALESCE(left_at,0) AS left_at, updated_at`

const toGroup = (r: Row): Group => ({
	jid: r.string('jid'),
	name: r.string('name'),
	ownerJID: r.string('owner_jid'),
	isParent: r.int('is_parent') !== 0,
	linkedParentJID: r.string('linked_parent_jid'),
	createdAt: fromUnix(r.int('created_ts')),
	leftAt: fromUnix(r.int('left_at')),
	updatedAt: fromUnix(r.int('updated_at')),
})

export const upsertGroup = (db: StoreDb, jid: string, name: string, ownerJID: string, created: Date | null): void => {
	db.run(UPSERT_GROUP, jid, nullString(name), nullString(ownerJID), unixOf(created), db.nowUnix())
}

export const upsertGroupWithHierarchy = (
	db: StoreDb,
	jid: string,
	name: string,
	ownerJID: string,
	created: Date | null,
	isParent: boolean,
	linkedParentJID: string,
): void => {
	const linked = isParent ? '' : trimSpace(linkedParentJID)
	db.run(
		UPSERT_GROUP_WITH_HIERARCHY,
		jid,
		nullString(name),
		nullString(ownerJID),
		unixOf(created),
		boolToInt(isParent),
		nullString(linked),
		db.nowUnix(),
	)
}

export const markGroupLeft = (db: StoreDb, jid: string, leftAt: Date | null): void => {
	const at = leftAt ?? db.now()
	db.run('UPDATE groups SET left_at = ?, updated_at = ? WHERE jid = ?', unixOf(at), db.nowUnix(), jid)
}

export const markGroupsMissingFrom = (db: StoreDb, joined: Record<string, boolean>, leftAt: Date | null): void => {
	const at = leftAt ?? db.now()
	const joinedJIDs = db.query('SELECT jid FROM groups WHERE left_at IS NULL', [], (r) => r.string('jid'))
	const missing = joinedJIDs.filter((jid) => !(Object.hasOwn(joined, jid) && joined[jid]))
	for (const jid of missing) markGroupLeft(db, jid, at)
}

const count = (db: StoreDb, sql: string): number => db.queryOne(sql, [], (r) => r.int('n')) ?? 0

export const countGroups = (db: StoreDb): number => count(db, 'SELECT COUNT(1) AS n FROM groups WHERE left_at IS NULL')

export const countLeftGroups = (db: StoreDb): number => count(db, 'SELECT COUNT(1) AS n FROM groups WHERE left_at IS NOT NULL')

export const replaceGroupParticipants = (db: StoreDb, groupJID: string, participants: GroupParticipant[]): void => {
	db.transaction(() => {
		db.run('DELETE FROM group_participants WHERE group_jid = ?', groupJID)
		const now = db.nowUnix()
		for (const participant of participants) {
			const trimmed = trimSpace(participant.role)
			const role = trimmed === '' ? 'member' : trimmed
			db.run('INSERT INTO group_participants(group_jid, user_jid, role, updated_at) VALUES(?, ?, ?, ?)', groupJID, participant.userJID, role, now)
		}
	})
}

const attachMemberLabels = (db: StoreDb, group: string, participants: GroupParticipant[]): void => {
	const exists = db.queryOne("SELECT 1 AS one FROM sqlite_master WHERE name = ? AND type IN ('table','view')", ['group_member_labels'], (r) => r.int('one'))
	if (exists === undefined) return
	const labels = new Map(
		db.query('SELECT user_jid,label,label_timestamp FROM group_member_labels WHERE group_jid=?', [group], (r) => [
			r.string('user_jid'),
			{ text: r.string('label'), timestamp: r.int('label_timestamp') },
		] as const),
	)
	for (const p of participants) {
		const l = labels.get(p.userJID)
		if (l === undefined) continue
		p.label = l.text
		p.labelUpdatedAt = l.timestamp
	}
}

export const listGroupParticipants = (db: StoreDb, groupJID: string): GroupParticipant[] => {
	const jid = trimSpace(groupJID)
	if (jid === '') throw new Error(GROUP_REQUIRED)
	const out = db.query(
		`SELECT group_jid, user_jid, COALESCE(role, 'member') AS role, updated_at
FROM group_participants
WHERE group_jid = ?
ORDER BY CASE role
    WHEN 'superadmin' THEN 1
    WHEN 'admin' THEN 2
    ELSE 3
END, user_jid ASC`,
		[jid],
		(r): GroupParticipant => ({
			label: null,
			labelUpdatedAt: null,
			groupJID: r.string('group_jid'),
			userJID: r.string('user_jid'),
			role: r.string('role'),
			updatedAt: fromUnix(r.int('updated_at')),
		}),
	)
	attachMemberLabels(db, jid, out)
	return out
}

export const listGroups = (db: StoreDb, query: string, limit: number): Group[] => {
	const max = limit <= 0 ? 50 : limit
	let sql = `${GROUP_SELECT} FROM groups WHERE left_at IS NULL`
	const args: (string | number)[] = []
	if (trimSpace(query) !== '') {
		const needle = likeContains(query)
		sql += ` AND (LOWER(name) LIKE LOWER(?) ESCAPE '\\' OR LOWER(jid) LIKE LOWER(?) ESCAPE '\\')`
		args.push(needle, needle)
	}
	sql += ' ORDER BY COALESCE(created_ts,0) DESC LIMIT ?'
	args.push(max)
	return db.query(sql, args, toGroup)
}

export const deleteGroup = (db: StoreDb, jid: string): void => {
	const trimmed = trimSpace(jid)
	if (trimmed === '') throw new Error(GROUP_REQUIRED)
	db.run('DELETE FROM groups WHERE jid = ?', trimmed)
}

export const deleteGroupLocalData = (db: StoreDb, jid: string): void => {
	const trimmed = trimSpace(jid)
	if (trimmed === '') throw new Error(GROUP_REQUIRED)
	db.transaction(() => {
		db.run('DELETE FROM groups WHERE jid = ?', trimmed)
		db.run('DELETE FROM poll_votes WHERE chat_jid = ?', trimmed)
		db.run('DELETE FROM polls WHERE chat_jid = ?', trimmed)
		db.run('DELETE FROM message_locations WHERE chat_jid = ?', trimmed)
		db.run('DELETE FROM starred WHERE chat_jid = ?', trimmed)
		db.run('DELETE FROM chats WHERE jid = ?', trimmed)
	})
}

export const listLeftGroups = (db: StoreDb): Group[] =>
	db.query(`${GROUP_SELECT}\nFROM groups\nWHERE left_at IS NOT NULL\nORDER BY left_at DESC`, [], toGroup)

export const listPrunableGroups = (db: StoreDb, days: number, includeActive: boolean): Group[] => {
	if (days < 0) throw new Error('days must not be negative')
	if (includeActive && days <= 0) throw new Error('days must be positive when pruning active groups')
	const cutoff = days > 0 ? daysAgoUnix(db.now(), days) : 0
	return db.query(
		`
		SELECT jid, name, owner_jid, is_parent, linked_parent_jid, created_ts, left_at, updated_at
		FROM (
			SELECT
				g.jid,
				COALESCE(g.name,'') AS name,
				COALESCE(g.owner_jid,'') AS owner_jid,
				g.is_parent,
				COALESCE(g.linked_parent_jid,'') AS linked_parent_jid,
				COALESCE(g.created_ts,0) AS created_ts,
				COALESCE(g.left_at,0) AS left_at,
				g.updated_at,
				CASE
					WHEN COALESCE(MAX(m.ts), 0) > COALESCE(c.last_message_ts, 0) THEN COALESCE(MAX(m.ts), 0)
					ELSE COALESCE(c.last_message_ts, 0)
				END AS activity_ts
			FROM groups g
			LEFT JOIN chats c ON c.jid = g.jid
			LEFT JOIN messages m ON m.chat_jid = g.jid
			GROUP BY g.jid
		)
		WHERE
			(left_at > 0 AND (? = 0 OR left_at < ?))
			OR (? = 1 AND left_at = 0 AND activity_ts > 0 AND activity_ts < ?)
		ORDER BY CASE WHEN left_at > 0 THEN left_at ELSE activity_ts END ASC
	`,
		[cutoff, cutoff, boolToInt(includeActive), cutoff],
		toGroup,
	)
}

export const deleteLeftGroups = (db: StoreDb): number => db.run('DELETE FROM groups WHERE left_at IS NOT NULL')

export const deleteLeftGroupsOlderThan = (db: StoreDb, days: number): number => {
	if (days <= 0) throw new Error('days must be positive')
	return db.run('DELETE FROM groups WHERE left_at IS NOT NULL AND left_at < ?', daysAgoUnix(db.now(), days))
}

export const upsertMemberLabel = (db: StoreDb, group: string, user: string, label: string, timestamp: number): void => {
	if (!group.endsWith('@g.us') || user === '' || timestamp <= 0) throw new Error('group, participant and positive label timestamp are required')
	db.run(
		`INSERT INTO group_member_labels VALUES(?,?,?,?) ON CONFLICT(group_jid,user_jid)
 DO UPDATE SET label=excluded.label,label_timestamp=excluded.label_timestamp
 WHERE excluded.label_timestamp>group_member_labels.label_timestamp`,
		group,
		user,
		label,
		timestamp,
	)
}
