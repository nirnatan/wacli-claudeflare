import { describe, expect, it } from 'vitest'
import { upsertChat } from '../../src/store/chats'
import { getMessage, messageLocalMediaPaths, upsertMessage } from '../../src/store/messages'
import { ensureSchema } from '../../src/store/schema'
import { withStore } from './harness'
import { ORACLE_NOW_SECONDS } from './normalize'

// Go fills message_diagnostics and local_path through methods this slice does not port (RecordMessageDiagnostic,
// MarkMediaDownloaded), so a scenario cannot create those rows. These tests set them up by hand and read them through the ported methods.
const CHAT = '111@s.whatsapp.net'
const DAY = 86_400

const storeMessages = (db: Parameters<Parameters<typeof withStore>[0]>[0], ids: string[]) => {
	ensureSchema(db)
	upsertChat(db, CHAT, 'dm', 'Alice', new Date(ORACLE_NOW_SECONDS * 1000))
	for (const msgID of ids) upsertMessage(db, { chatJID: CHAT, msgID, displayText: '(message)', timestamp: new Date(ORACLE_NOW_SECONDS * 1000) })
}

describe('message diagnostics', () => {
	it('attach to a message observed within the last seven days and not to an older one', async () => {
		const [fresh, stale, none] = await withStore((db, storage) => {
			storeMessages(db, ['fresh', 'stale', 'none'])
			const record = (msgID: string, observedAt: number) => storage.sql.exec('INSERT INTO message_diagnostics VALUES (?, ?, ?, ?, ?)', CHAT, msgID, 'undecryptable', 'no session', observedAt)
			record('fresh', ORACLE_NOW_SECONDS - 7 * DAY)
			record('stale', ORACLE_NOW_SECONDS - 7 * DAY - 1)
			return ['fresh', 'stale', 'none'].map((msgID) => getMessage(db, CHAT, msgID).diagnostic)
		})
		expect(fresh).toEqual({ kind: 'undecryptable', detail: 'no session', observedAt: ORACLE_NOW_SECONDS - 7 * DAY })
		expect(stale).toBeNull()
		expect(none).toBeNull()
	})
})

describe('messageLocalMediaPaths', () => {
	it('lists the message path and its aliases once each, sorted, skipping empty paths', async () => {
		const paths = await withStore((db, storage) => {
			storeMessages(db, ['m', 'other'])
			storage.sql.exec("UPDATE messages SET local_path = 'b/main.jpg' WHERE msg_id = 'm'")
			storage.sql.exec("UPDATE messages SET local_path = 'z/other.jpg' WHERE msg_id = 'other'")
			for (const path of ['a/alias.jpg', 'b/main.jpg', '']) storage.sql.exec('INSERT INTO message_local_media_aliases (chat_jid, msg_id, local_path) VALUES (?, ?, ?)', CHAT, 'm', path)
			return messageLocalMediaPaths(db, ` ${CHAT} `, ' m ')
		})
		expect(paths).toEqual(['a/alias.jpg', 'b/main.jpg'])
	})
})
