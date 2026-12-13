// Port of attachMessageDiagnostics from wacli's message_diagnostics.go.
import type { StoreDb } from './db'
import type { Message } from './types'
import { daysAgoUnix } from './util'

export function attachMessageDiagnostics(db: StoreDb, messages: Message[]): void {
	const since = daysAgoUnix(db.now(), 7)
	for (const m of messages) {
		const diagnostic = db.queryOne(
			`SELECT kind,detail,observed_at FROM message_diagnostics WHERE chat_jid=? AND msg_id=? AND observed_at>=?`,
			[m.chatJID, m.msgID, since],
			(r) => ({ kind: r.string('kind'), detail: r.string('detail'), observedAt: r.int('observed_at') }),
		)
		if (diagnostic !== undefined) m.diagnostic = diagnostic
	}
}
