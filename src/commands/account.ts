import { isoTimeOrNull } from '../read/time'
import type { AccountStatusResult } from '../read/types'
import type { SessionState } from '../wa/session-state'
import { paramsOf } from './define'
import { defineRead } from './read'

const WHATSAPP: Record<SessionState['kind'], AccountStatusResult['whatsapp']> = { unpaired: 'not_linked', pairing: 'pairing', paired: 'linked', revoked: 'logged_out' }

const OWNER_ACTION = "Nothing new arrives until the owner links this service to their WhatsApp again from the service's pages. Tell the owner; no tool can link it."

export const accountCommands = {
	'account.status': defineRead({
		tool: 'account_status',
		description:
			"WhatsApp link and freshness: whether the owner's WhatsApp is linked to this service, when the stored messages were last synced (`syncedAt`), whether a sync is running, when the next is due, and how the last ended (`lastSync.endedAt` is absent while a sync runs and for a sync that was interrupted, whose end is not known). `sending` says whether the owner has turned sending on; when it is off, every send is refused and only the owner can turn it on, from the account page. When `whatsapp` is not `linked`, `ownerAction` says what to tell the owner.",
		params: paramsOf({}),
		run: ({ session, sync, modes }): AccountStatusResult => {
			const status = sync.status()
			const whatsapp = WHATSAPP[session.state.kind]
			const endKnown = status.running === null && status.lastOutcome !== 'interrupted' // a running or an interrupted attempt's time is its start
			const endedAt = endKnown ? isoTimeOrNull(status.lastAttemptAt) : null
			return {
				whatsapp,
				...(whatsapp === 'linked' ? {} : { ownerAction: OWNER_ACTION }),
				sending: modes.mode === 'read-send' ? 'on' : 'off',
				syncing: status.running !== null,
				nextSyncAt: isoTimeOrNull(status.nextSyncAt),
				lastSync:
					status.lastOutcome === null
						? null
						: { outcome: status.lastOutcome, ...(endedAt === null ? {} : { endedAt }), ...(status.lastError === null ? {} : { error: status.lastError }) },
			}
		},
	}),
}
