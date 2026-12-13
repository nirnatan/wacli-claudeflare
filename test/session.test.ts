import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { DisconnectReason, initAuthCreds } from 'baileys'
import type { AuthenticationCreds } from 'baileys'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthStore } from '../src/wa/auth-store'
import { SETTLE_MS } from '../src/wa/connection'
import { CONNECT_WAIT_MS, FIRST_PAIRING_DATA_WAIT_MS, PAIRING_DEADLINE_MS, REMOTE_LOGOUT_WAIT_MS, Session } from '../src/wa/session'
import { FakeWhatsApp, hang } from './fake-whatsapp'

const JID = '15550001111:7@s.whatsapp.net'
const PHONE = '15550001111'

let objects = 0

interface Harness {
	session: Session
	auth: AuthStore
	wa: FakeWhatsApp
}

const withSession = <T>(body: (harness: Harness) => Promise<T>, prepare?: (auth: AuthStore) => void) =>
	runInDurableObject(env.ACCOUNT.getByName(`session-${++objects}`), (_instance, state) => {
		const auth = new AuthStore(state.storage)
		prepare?.(auth)
		const wa = new FakeWhatsApp()
		return body({ session: new Session(auth, wa.createSocket), auth, wa })
	})

const linkedCreds = (): AuthenticationCreds => ({
	...initAuthCreds(),
	me: { id: JID },
	account: { details: new Uint8Array([1]) },
})

const asPaired = (auth: AuthStore) => {
	auth.saveCreds(linkedCreds())
	auth.saveState({ kind: 'paired', jid: JID, pairedAt: 1 })
}

const flush = async () => {
	for (let i = 0; i < 20; i++) await Promise.resolve()
}

const outcome = <T>(promise: Promise<T>) => {
	const seen: { value?: T; error?: unknown; settled: boolean } = { settled: false }
	promise.then(
		(value) => Object.assign(seen, { value, settled: true }),
		(error: unknown) => Object.assign(seen, { error, settled: true }),
	)
	return seen
}

async function pairByQr({ session, wa }: Harness): Promise<void> {
	const started = session.start({ method: 'qr' })
	await flush()
	wa.last.offerQr('QR-1')
	await started
	wa.last.accept(JID)
	wa.last.close(DisconnectReason.restartRequired)
	await flush()
}

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
})

describe('pairing', () => {
	it('pairs by QR, reconnecting once after the phone accepts', () =>
		withSession(async (harness) => {
			const { session, auth, wa } = harness
			const started = session.start({ method: 'qr' })
			await flush()
			wa.last.offerQr('QR-1')
			expect(await started).toEqual({ method: 'qr', qr: 'QR-1' })
			expect(await session.status({ connect: false })).toEqual({ state: { kind: 'pairing', method: 'qr', startedAt: expect.any(Number) }, qr: 'QR-1' })

			wa.last.offerQr('QR-2')
			expect(await session.start({ method: 'qr' })).toEqual({ method: 'qr', qr: 'QR-2' })

			wa.last.accept(JID)
			expect(auth.loadState()).toMatchObject({ kind: 'pairing', jid: JID })
			wa.last.close(DisconnectReason.restartRequired)
			await flush()
			expect(wa.sockets).toHaveLength(2)
			expect(wa.last.creds.account).toBeDefined() // the reconnect logs in with the stored, linked creds

			wa.last.open()
			expect(session.state).toMatchObject({ kind: 'paired', jid: JID })
			expect(auth.loadState()).toMatchObject({ kind: 'paired', jid: JID })
			expect(auth.loadCreds()?.me?.lid).toBe('1@lid')

			await vi.advanceTimersByTimeAsync(SETTLE_MS)
			expect(wa.last.closed).toBe(true)
			expect(session.state).toMatchObject({ kind: 'paired' })
		}))

	it('pairs by phone code', () =>
		withSession(async ({ session, auth, wa }) => {
			const started = session.start({ method: 'code', phone: PHONE })
			await flush()
			wa.last.offerQr('ref-1')
			expect(await started).toEqual({ method: 'code', code: 'ABCD1234' })
			wa.last.offerQr('ref-2')
			expect(wa.last.calls.filter((call) => call.startsWith('code:'))).toEqual([`code:${PHONE}`])

			wa.last.accept(JID)
			wa.last.close(DisconnectReason.restartRequired)
			await flush()
			wa.last.open()
			expect(session.state).toMatchObject({ kind: 'paired', jid: JID })
			expect(auth.loadCreds()?.account).toBeDefined()
		}))

	it('refuses a second start with different parameters', () =>
		withSession(async ({ session, wa }) => {
			void session.start({ method: 'qr' }).catch(() => {})
			await flush()
			wa.last.offerQr('QR-1')
			await expect(session.start({ method: 'code', phone: PHONE })).rejects.toMatchObject({ code: 'conflict' })
		}))

	it('fails when WhatsApp offers nothing in time', () =>
		withSession(async ({ session, auth, wa }) => {
			const started = outcome(session.start({ method: 'qr' }))
			await flush()
			await vi.advanceTimersByTimeAsync(FIRST_PAIRING_DATA_WAIT_MS)
			expect(started.error).toMatchObject({ code: 'timeout' })
			expect(session.state).toEqual({ kind: 'unpaired' })
			expect(auth.loadCreds()).toBeNull()
			expect(wa.last.closed).toBe(true)
		}))

	it('gives up at the pairing deadline when nobody scans', () =>
		withSession(async ({ session, auth, wa }) => {
			const started = session.start({ method: 'qr' })
			await flush()
			wa.last.offerQr('QR-1')
			await started
			await vi.advanceTimersByTimeAsync(PAIRING_DEADLINE_MS)
			expect(session.state).toEqual({ kind: 'unpaired' })
			expect(await session.status({ connect: false })).toEqual({ state: { kind: 'unpaired' } })
			expect(auth.loadCreds()).toBeNull()
			expect(wa.last.closed).toBe(true)
		}))

	it('marks the session revoked when WhatsApp logs out a device it had linked', () =>
		withSession(async (harness) => {
			await pairByQr(harness)
			harness.wa.last.close(DisconnectReason.loggedOut, 'removed on the phone')
			await flush()
			expect(harness.session.state).toMatchObject({ kind: 'revoked', reason: 'removed on the phone' })
		}))

	it('cancels a pairing that the phone has not accepted on logout', () =>
		withSession(async ({ session, auth, wa }) => {
			const started = outcome(session.start({ method: 'qr' }))
			await flush()
			const result = await session.logout({ force: false })
			await flush()
			expect(result).toEqual({ state: { kind: 'unpaired' }, unlink: 'not_linked' })
			expect(started.error).toMatchObject({ code: 'conflict' })
			expect(auth.loadCreds()).toBeNull()
			expect(wa.last.closed).toBe(true)
			expect(wa.last.calls).not.toContain('logout')
		}))
})

describe('a restart in the middle of pairing', () => {
	it('keeps the session when WhatsApp had already linked the device', () =>
		withSession(
			async ({ session, auth }) => {
				expect(session.state).toMatchObject({ kind: 'paired', jid: JID })
				expect(auth.loadState()).toMatchObject({ kind: 'paired' })
				expect(auth.loadCreds()?.account).toBeDefined()
			},
			(auth) => {
				auth.saveCreds(linkedCreds())
				auth.saveState({ kind: 'pairing', method: 'qr', startedAt: 1, jid: JID })
			},
		))

	it('wipes credentials when the phone never accepted', () =>
		withSession(
			async ({ session, auth }) => {
				expect(session.state).toEqual({ kind: 'unpaired' })
				expect(auth.loadCreds()).toBeNull()
			},
			(auth) => {
				auth.saveCreds({ ...initAuthCreds(), me: { id: `${PHONE}@s.whatsapp.net`, name: '~' } }) // what requestPairingCode stores before acceptance
				auth.saveState({ kind: 'pairing', method: 'qr', startedAt: 1 })
			},
		))
})

describe('status with connect', () => {
	it('reports a paired account as connected once the socket opens', () =>
		withSession(async ({ session, wa }) => {
			const status = session.status({ connect: true })
			await flush()
			wa.last.open()
			expect(await status).toMatchObject({ state: { kind: 'paired' }, connected: true })
		}, asPaired))

	it('reports not connected when the socket does not open in time', () =>
		withSession(async ({ session, wa }) => {
			const status = session.status({ connect: true })
			await flush()
			await vi.advanceTimersByTimeAsync(CONNECT_WAIT_MS)
			expect(await status).toMatchObject({ state: { kind: 'paired' }, connected: false })
			expect(wa.last.closed).toBe(true)
		}, asPaired))
})

describe('logout of a linked device', () => {
	it('sends the unlink request to WhatsApp, then deletes the creds', () =>
		withSession(async ({ session, auth, wa }) => {
			const result = session.logout({ force: false })
			await flush()
			wa.last.open()
			expect(await result).toEqual({ state: { kind: 'unpaired' }, unlink: 'requested' })
			expect(wa.last.calls).toContain('logout')
			expect(auth.loadCreds()).toBeNull()
		}, asPaired))

	it('counts a loggedOut close while connecting as the confirmation', () =>
		withSession(async ({ session, auth, wa }) => {
			const result = session.logout({ force: false })
			await flush()
			wa.last.close(DisconnectReason.loggedOut)
			expect(await result).toEqual({ state: { kind: 'unpaired' }, unlink: 'confirmed' })
			expect(auth.loadCreds()).toBeNull()
		}, asPaired))

	it('keeps the creds when WhatsApp cannot be reached', () =>
		withSession(async ({ session, auth, wa }) => {
			wa.fetchVersion = async () => {
				throw new Error('fetch failed')
			}
			await expect(session.logout({ force: false })).rejects.toMatchObject({ code: 'upstream' })
			expect(session.state).toMatchObject({ kind: 'paired', jid: JID })
			expect(auth.loadCreds()?.account).toBeDefined()
		}, asPaired))

	it('keeps the creds when WhatsApp rejects the unlink', () =>
		withSession(async ({ session, auth, wa }) => {
			const result = outcome(session.logout({ force: false }))
			await flush()
			wa.last.sendLogout = async () => {
				throw new Error('Connection Closed')
			}
			wa.last.open()
			await flush()
			expect(result.error).toMatchObject({ code: 'upstream' })
			expect(session.state).toMatchObject({ kind: 'paired' })
			expect(auth.loadCreds()?.account).toBeDefined()
		}, asPaired))

	it('keeps the creds when the unlink times out', () =>
		withSession(async ({ session, auth, wa }) => {
			const result = outcome(session.logout({ force: false }))
			await flush()
			wa.last.sendLogout = hang
			wa.last.open()
			await vi.advanceTimersByTimeAsync(REMOTE_LOGOUT_WAIT_MS)
			await flush()
			expect(result.error).toMatchObject({ code: 'upstream' })
			expect(auth.loadCreds()?.account).toBeDefined()
		}, asPaired))

	it('deletes the creds anyway when forced', () =>
		withSession(async ({ session, auth, wa }) => {
			wa.fetchVersion = async () => {
				throw new Error('fetch failed')
			}
			expect(await session.logout({ force: true })).toEqual({ state: { kind: 'unpaired' }, unlink: 'forced' })
			expect(auth.loadCreds()).toBeNull()
		}, asPaired))

	it('requests the unlink of a device the phone accepted while the connection restarts', () =>
		withSession(async (harness) => {
			await pairByQr(harness)
			const { session, auth, wa } = harness
			const result = session.logout({ force: false })
			await flush()
			wa.last.open()
			expect(await result).toEqual({ state: { kind: 'unpaired' }, unlink: 'requested' })
			expect(wa.sockets).toHaveLength(2)
			expect(wa.last.calls).toContain('logout')
			expect(auth.loadCreds()).toBeNull()
		}))

	it('keeps a device the phone accepted while the connection restarts', () =>
		withSession(async (harness) => {
			const { session, auth, wa } = harness
			const started = session.start({ method: 'qr' })
			await flush()
			wa.last.offerQr('QR-1')
			await started
			wa.last.accept(JID)
			wa.fetchVersion = hang
			wa.last.close(DisconnectReason.restartRequired)
			await flush()

			const result = outcome(session.logout({ force: false }))
			await vi.advanceTimersByTimeAsync(CONNECT_WAIT_MS)
			await flush()
			expect(result.error).toMatchObject({ code: 'upstream' })
			expect(session.state).toMatchObject({ kind: 'paired', jid: JID })
			expect(auth.loadCreds()?.account).toBeDefined()

			const forced = session.logout({ force: true })
			await vi.advanceTimersByTimeAsync(CONNECT_WAIT_MS)
			expect(await forced).toEqual({ state: { kind: 'unpaired' }, unlink: 'forced' })
			expect(auth.loadCreds()).toBeNull()
		}))
})

describe('a stale pairing', () => {
	it('cannot end a newer pairing when its code request fails late', () =>
		withSession(async ({ session, auth, wa }) => {
			void session.start({ method: 'code', phone: PHONE }).catch(() => {})
			await flush()
			let failCodeRequest!: (error: Error) => void
			wa.last.sendPairingRequest = () => new Promise((_resolve, reject) => (failCodeRequest = reject))
			wa.last.offerQr('ref-1')
			await session.logout({ force: false })

			const second = session.start({ method: 'qr' })
			await flush()
			wa.last.offerQr('QR-B')
			await second
			failCodeRequest(new Error('Connection Closed'))
			await flush()

			expect(session.state).toMatchObject({ kind: 'pairing', method: 'qr' })
			expect(await session.status({ connect: false })).toMatchObject({ qr: 'QR-B' })
			expect(auth.loadState()).toMatchObject({ kind: 'pairing' })
			expect(wa.last.closed).toBe(false)
		}))

	it('aborts the version fetch and builds no socket for a pairing cancelled while connecting', () =>
		withSession(async ({ session, wa }) => {
			let releaseFirst!: () => void
			let firstSignal!: AbortSignal
			wa.fetchVersion = (signal) => {
				firstSignal = signal
				return new Promise<void>((resolve) => (releaseFirst = resolve))
			}
			void session.start({ method: 'qr' }).catch(() => {})
			await flush()
			await session.logout({ force: false })
			expect(firstSignal.aborted).toBe(true)

			wa.fetchVersion = async () => {}
			const second = session.start({ method: 'qr' })
			await flush()
			const current = wa.last
			current.offerQr('QR-B')
			await second
			releaseFirst()
			await flush()

			expect(wa.sockets).toEqual([current])
			expect(current.closed).toBe(false)
			expect(await session.status({ connect: false })).toMatchObject({ qr: 'QR-B' })
		}))
})

describe('after the phone accepts', () => {
	it('stops handing out the used QR and says linking is finishing', () =>
		withSession(async ({ session, wa }) => {
			const started = session.start({ method: 'qr' })
			await flush()
			wa.last.offerQr('QR-1')
			await started
			wa.last.accept(JID)

			const status = await session.status({ connect: false })
			expect(status).not.toHaveProperty('qr')
			expect(status).toMatchObject({ state: { kind: 'pairing' }, linking: true })
			expect(await session.start({ method: 'qr' })).toEqual({ method: 'qr', linking: true })
		}))
})

describe('loggedOut while pairing', () => {
	it('returns to unpaired and deletes creds that were never linked', () =>
		withSession(async ({ session, auth, wa }) => {
			const started = session.start({ method: 'code', phone: PHONE })
			await flush()
			wa.last.offerQr('ref-1')
			await started
			expect(auth.loadCreds()?.me).toBeDefined()
			wa.last.close(DisconnectReason.loggedOut)
			await flush()
			expect(session.state).toEqual({ kind: 'unpaired' })
			expect(auth.loadState()).toEqual({ kind: 'unpaired' })
			expect(auth.loadCreds()).toBeNull()
		}))
})
