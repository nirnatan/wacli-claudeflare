import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { initAuthCreds } from 'baileys'
import type { AuthenticationCreds } from 'baileys'
import { describe, expect, it } from 'vitest'
import { AuthStore } from '../src/wa/auth-store'
import { Session } from '../src/wa/session'

const restartMidPairing = (name: string, prepare: (creds: AuthenticationCreds) => void) =>
	runInDurableObject(env.ACCOUNT.getByName(name), (_instance, state) => {
		const auth = new AuthStore(state.storage)
		const creds = initAuthCreds()
		prepare(creds)
		auth.saveCreds(creds)
		auth.saveState({ kind: 'pairing', method: 'qr', startedAt: 1 })
		const session = new Session(new AuthStore(state.storage))
		return { state: session.state, creds: auth.loadCreds(), stored: auth.loadState() }
	})

describe('a restart in the middle of pairing', () => {
	it('keeps the session when WhatsApp had already linked the device', async () => {
		const after = await restartMidPairing('restart-linked', (creds) => {
			creds.me = { id: '15550001111:7@s.whatsapp.net' }
			creds.account = { details: Buffer.from([1, 2, 3]) }
		})
		expect(after.state).toMatchObject({ kind: 'paired', jid: '15550001111:7@s.whatsapp.net' })
		expect(after.stored).toMatchObject({ kind: 'paired' })
		expect(after.creds?.account).toBeDefined()
	})

	it('wipes credentials when the phone never accepted', async () => {
		const after = await restartMidPairing('restart-unaccepted', (creds) => {
			creds.me = { id: '15550001111@s.whatsapp.net', name: '~' } // what requestPairingCode stores before acceptance
		})
		expect(after.state).toEqual({ kind: 'unpaired' })
		expect(after.creds).toBeNull()
	})
})
