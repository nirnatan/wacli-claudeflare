import { DisconnectReason, initAuthCreds } from 'baileys'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthStore } from '../src/wa/auth-store'
import { SETTLE_MS } from '../src/wa/connection'
import { CONNECT_WAIT_MS, FIRST_PAIRING_DATA_WAIT_MS, PAIRING_DEADLINE_MS, REMOTE_LOGOUT_WAIT_MS, Session } from '../src/wa/session'
import type { SessionReport } from '../src/wa/session'
import { fail, FakeWhatsApp, hang } from './fake-whatsapp'
import type { FakeSocket } from './fake-whatsapp'
import { flush, JID, linkedCreds, noHooks, withStore } from './helpers'

const PHONE = '15550001111'

interface Harness {
	session: Session
	auth: AuthStore
	wa: FakeWhatsApp
	reports: SessionReport[]
}

const withSession = <T>(body: (harness: Harness) => Promise<T>, prepare?: (auth: AuthStore) => void) =>
	withStore((auth) => {
		prepare?.(auth)
		const wa = new FakeWhatsApp()
		const reports: SessionReport[] = []
		return body({ session: new Session(auth, wa.createSocket, (report) => reports.push(report), noHooks), auth, wa, reports })
	})

const asPaired = (auth: AuthStore) => {
	auth.saveCreds(linkedCreds())
	auth.saveState({ kind: 'paired', jid: JID, pairedAt: 1 })
}

const outcome = <T>(promise: Promise<T>) => {
	const seen: { value?: T; error?: unknown; settled: boolean } = { settled: false }
	promise.then(
		(value) => Object.assign(seen, { value, settled: true }),
		(error: unknown) => Object.assign(seen, { error, settled: true }),
	)
	return seen
}

async function startQr({ session, wa }: Harness) {
	const started = session.start({ method: 'qr' })
	await flush()
	wa.last.offerQr('QR-1')
	return started
}

async function pairByQr(harness: Harness): Promise<void> {
	await startQr(harness)
	const { wa } = harness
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
			expect(await startQr(harness)).toEqual({ method: 'qr', qr: 'QR-1' })
			expect(await session.status({ connect: false })).toEqual({ state: { kind: 'pairing', method: 'qr', startedAt: expect.any(Number) }, pairing: { stage: 'offered', offer: { method: 'qr', qr: 'QR-1' } } })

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
			expect(await session.status({ connect: false })).toMatchObject({ pairing: { stage: 'requesting', method: 'code' } })
			wa.last.offerQr('ref-1')
			expect(await started).toEqual({ method: 'code', code: 'ABCD1234' })
			expect(await session.status({ connect: false })).toEqual({ state: { kind: 'pairing', method: 'code', startedAt: expect.any(Number) }, pairing: { stage: 'offered', offer: { method: 'code', code: 'ABCD1234' } } })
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
		withSession(async (harness) => {
			await startQr(harness)
			await expect(harness.session.start({ method: 'code', phone: PHONE })).rejects.toMatchObject({ code: 'conflict' })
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
		withSession(async (harness) => {
			const { session, auth, wa } = harness
			await startQr(harness)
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
	it('opens no socket while unpaired', () =>
		withSession(async ({ session, wa }) => {
			expect(await session.status({ connect: true })).toEqual({ state: { kind: 'unpaired' } })
			expect(wa.sockets).toHaveLength(0)
		}))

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
			wa.fetchVersion = fail('fetch failed')
			await expect(session.logout({ force: false })).rejects.toMatchObject({ code: 'upstream' })
			expect(session.state).toMatchObject({ kind: 'paired', jid: JID })
			expect(auth.loadCreds()?.account).toBeDefined()
		}, asPaired))

	it('keeps the creds when WhatsApp rejects the unlink', () =>
		withSession(async ({ session, auth, wa }) => {
			const result = outcome(session.logout({ force: false }))
			await flush()
			wa.last.sendLogout = fail('Connection Closed')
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
			wa.fetchVersion = fail('fetch failed')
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
			await startQr(harness)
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

describe('cancel', () => {
	const stages: [string, 'qr' | 'code', (harness: Harness) => unknown][] = [
		['before WhatsApp offers anything', 'qr', ({ session }) => outcome(session.start({ method: 'qr' }))],
		['with a QR shown', 'qr', (harness) => startQr(harness)],
		['while WhatsApp has not yet offered a way to pair by code', 'code', ({ session }) => outcome(session.start({ method: 'code', phone: PHONE }))],
	]
	it.each(stages)('ends a pairing the phone has not accepted %s, without sending an unlink', (_stage, method, begin) =>
		withSession(async (harness) => {
			const { session, auth, wa, reports } = harness
			await begin(harness)
			await flush()

			expect(session.cancel()).toEqual({ cancelled: true, state: { kind: 'unpaired' } })
			await flush()
			expect(await session.status({ connect: false })).toEqual({ state: { kind: 'unpaired' } })
			expect(auth.loadCreds()).toBeNull()
			expect(wa.last.closed).toBe(true)
			expect(wa.last.calls).not.toContain('logout')
			expect(reports).toEqual([
				{ type: 'pairing', method, durationMs: expect.any(Number), failure: expect.objectContaining({ code: 'conflict', message: 'pairing cancelled' }) },
				expect.objectContaining({ type: 'ended', ending: 'cancelled' }),
			])
		}))

	it('rejects the start call that was waiting for the offer', () =>
		withSession(async ({ session }) => {
			const started = outcome(session.start({ method: 'qr' }))
			await flush()
			session.cancel()
			await flush()
			expect(started.error).toMatchObject({ code: 'conflict', message: 'pairing cancelled' })
		}))

	it('is one synchronous step, so nothing can happen between its check and its cancel', () =>
		withSession(async (harness) => {
			await startQr(harness)
			expect(harness.session.cancel()).not.toBeInstanceOf(Promise)
		}))

	it('refuses once the phone accepted, keeps the credentials, and lets the link finish', () =>
		withSession(async (harness) => {
			const { session, auth, wa } = harness
			await startQr(harness)
			wa.last.accept(JID)

			expect(() => session.cancel()).toThrow(expect.objectContaining({ code: 'conflict', message: expect.stringContaining('already accepted') }))
			expect(session.state).toMatchObject({ kind: 'pairing', jid: JID })
			expect(auth.loadCreds()?.me?.id).toBe(JID)
			expect(wa.last.closed).toBe(false)

			wa.last.close(DisconnectReason.restartRequired)
			await flush()
			wa.last.open()
			expect(session.state).toMatchObject({ kind: 'paired', jid: JID })
		}))

	it('does nothing when nothing is pairing, and says so', () =>
		withSession(async ({ session, wa }) => {
			expect(session.cancel()).toEqual({ cancelled: false, state: { kind: 'unpaired' } })
			expect(wa.sockets).toHaveLength(0)
		}))

	it('leaves a paired device alone', () =>
		withSession(
			async ({ session, auth, wa }) => {
				expect(session.cancel()).toEqual({ cancelled: false, state: { kind: 'paired', jid: JID, pairedAt: 1 } })
				expect(auth.loadCreds()?.me?.id).toBe(JID)
				expect(wa.sockets).toHaveLength(0)
			},
			asPaired,
		))

	it('lets a new pairing start straight after, unaffected by the cancelled one', () =>
		withSession(async (harness) => {
			const { session, wa } = harness
			await startQr(harness)
			session.cancel()
			const second = session.start({ method: 'qr' })
			await flush()
			wa.last.offerQr('QR-B')
			expect(await second).toEqual({ method: 'qr', qr: 'QR-B' })
			expect(wa.last.closed).toBe(false)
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
			expect(await session.status({ connect: false })).toMatchObject({ pairing: { stage: 'offered', offer: { qr: 'QR-B' } } })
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
			expect(await session.status({ connect: false })).toMatchObject({ pairing: { stage: 'offered', offer: { qr: 'QR-B' } } })
		}))
})

describe('after the phone accepts', () => {
	it('stops handing out the used QR and says linking is finishing', () =>
		withSession(async (harness) => {
			const { session, wa } = harness
			await startQr(harness)
			wa.last.accept(JID)

			const status = await session.status({ connect: false })
			expect(status).toEqual({ state: expect.objectContaining({ kind: 'pairing', jid: JID }), pairing: { stage: 'linking' } })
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

describe('start preconditions', () => {
	it('refuses to pair an account that is already paired', () =>
		withSession(async ({ session, wa }) => {
			await expect(session.start({ method: 'qr' })).rejects.toMatchObject({ code: 'conflict', message: 'already paired; run auth.logout first' })
			expect(wa.sockets).toHaveLength(0)
		}, asPaired))

	it('refuses to pair a revoked account until it logs out', () =>
		withSession(
			async ({ session, wa }) => {
				await expect(session.start({ method: 'qr' })).rejects.toMatchObject({ code: 'conflict', message: 'session was revoked; run auth.logout first' })
				expect(wa.sockets).toHaveLength(0)
			},
			(auth) => auth.saveState({ kind: 'revoked', reason: 'removed on the phone', revokedAt: 1 }),
		))
})

describe('a second start while pairing', () => {
	it('gives every caller of the same phone the same code and refuses another phone', () =>
		withSession(async ({ session, wa }) => {
			const first = session.start({ method: 'code', phone: PHONE })
			const second = session.start({ method: 'code', phone: PHONE })
			await flush()
			wa.last.offerQr('ref-1')
			expect(await first).toEqual({ method: 'code', code: 'ABCD1234' })
			expect(await second).toEqual({ method: 'code', code: 'ABCD1234' })
			await expect(session.start({ method: 'code', phone: '15550002222' })).rejects.toMatchObject({ code: 'conflict' })
			expect(wa.sockets).toHaveLength(1)
		}))
})

describe('a pairing that WhatsApp breaks off', () => {
	it.each([
		['with no error', (socket: FakeSocket) => socket.end(undefined), 'connection closed'],
		['with a plain error', (socket: FakeSocket) => socket.end(new Error('socket hung up')), 'socket hung up'],
		['with a status that is not a restart or a logout', (socket: FakeSocket) => socket.close(DisconnectReason.connectionClosed, 'Connection Closed'), 'Connection Closed'],
	])('fails when the connection closes %s', (_case, closeIt, message) =>
		withSession(async ({ session, auth, wa }) => {
			const started = outcome(session.start({ method: 'qr' }))
			await flush()
			closeIt(wa.last)
			await flush()
			expect(started.error).toMatchObject({ code: 'upstream', message })
			expect(session.state).toEqual({ kind: 'unpaired' })
			expect(auth.loadCreds()).toBeNull()
			expect(wa.last.closed).toBe(true)
		}))

	it('gives up on a second restart request and drops the unlinked creds', () =>
		withSession(async (harness) => {
			const { session, auth, wa } = harness
			await startQr(harness)
			wa.last.close(DisconnectReason.restartRequired)
			await flush()
			expect(wa.sockets).toHaveLength(2)
			wa.last.close(DisconnectReason.restartRequired)
			await flush()
			expect(wa.sockets).toHaveLength(2)
			expect(session.state).toEqual({ kind: 'unpaired' })
			expect(auth.loadCreds()).toBeNull()
		}))

	it('keeps a device the phone accepted when the second restart request arrives', () =>
		withSession(async (harness) => {
			const { session, auth, wa } = harness
			await startQr(harness)
			wa.last.accept(JID)
			wa.last.close(DisconnectReason.restartRequired)
			await flush()
			wa.last.close(DisconnectReason.restartRequired)
			await flush()
			expect(session.state).toMatchObject({ kind: 'paired', jid: JID })
			expect(auth.loadCreds()?.account).toBeDefined()
		}))

	it('fails when the socket opens without an account', () =>
		withSession(async ({ session, auth, wa }) => {
			const started = outcome(session.start({ method: 'qr' }))
			await flush()
			wa.last.open()
			await flush()
			expect(started.error).toMatchObject({ code: 'upstream', message: 'connected without an account' })
			expect(session.state).toEqual({ kind: 'unpaired' })
			expect(auth.loadCreds()).toBeNull()
			expect(wa.last.closed).toBe(true)
		}))
})

describe('a QR that arrives when nobody wants it', () => {
	it('is not turned into a pairing code request for a device the phone already accepted', () =>
		withSession(async ({ session, wa }) => {
			const started = outcome(session.start({ method: 'code', phone: PHONE }))
			await flush()
			wa.last.accept(JID)
			wa.last.offerQr('late')
			await flush()
			expect(wa.last.calls.filter((call) => call.startsWith('code:'))).toEqual([])
			expect(started.settled).toBe(false)
			expect(await session.status({ connect: false })).toMatchObject({ pairing: { stage: 'linking' } })
		}))

	it('is ignored once pairing has finished', () =>
		withSession(async ({ session, wa }) => {
			const started = session.start({ method: 'code', phone: PHONE })
			await flush()
			wa.last.offerQr('ref-1')
			await started
			wa.last.accept(JID)
			wa.last.close(DisconnectReason.restartRequired)
			await flush()
			wa.last.open()
			expect(session.state).toMatchObject({ kind: 'paired' })

			wa.last.offerQr('stale')
			expect(wa.last.calls.filter((call) => call.startsWith('code:'))).toEqual([])
			expect(await session.status({ connect: false })).toEqual({ state: expect.objectContaining({ kind: 'paired' }) })
		}))
})

describe('a pairing that cannot get a socket', () => {
	it('reports the version stage when the WhatsApp Web version cannot be fetched', () =>
		withSession(async ({ session, wa }) => {
			wa.fetchVersion = fail('sw.js unavailable')
			await expect(session.start({ method: 'qr' })).rejects.toMatchObject({
				code: 'upstream',
				message: 'could not fetch the WhatsApp Web version: sw.js unavailable',
			})
			expect(session.state).toEqual({ kind: 'unpaired' })
		}))

	it.each([
		['the socket cannot be built', async () => ({ ok: false, stage: 'socket', error: 'bad config' }) as const, 'could not create the socket: bad config'],
		['the factory throws', () => Promise.reject(new Error('exploded')), 'exploded'],
	])('reports an upstream failure when %s', (_case, createSocket, message) =>
		withStore(async (auth) => {
			const session = new Session(auth, createSocket, () => {}, noHooks)
			await expect(session.start({ method: 'qr' })).rejects.toMatchObject({ code: 'upstream', message })
			expect(session.state).toEqual({ kind: 'unpaired' })
			expect(auth.loadCreds()).toBeNull()
		}))

	it('rejects with the logout when a failed version fetch is the result of the cancel', () =>
		withSession(async ({ session, wa }) => {
			wa.fetchVersion = (signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))
			const started = outcome(session.start({ method: 'qr' }))
			await flush()
			await session.logout({ force: false })
			await flush()
			expect(started.error).toMatchObject({ code: 'conflict', message: 'pairing cancelled by logout' })
			expect(wa.sockets).toHaveLength(0)
		}))

	it('ends a socket that finished building just as the pairing was cancelled', () =>
		withStore(async (auth) => {
			const wa = new FakeWhatsApp()
			const session: Session = new Session(auth, async (given, signal) => {
				const created = await wa.createSocket(given, signal)
				void session.logout({ force: false })
				return created
			}, () => {}, noHooks)
			const started = outcome(session.start({ method: 'qr' }))
			await flush()
			expect(started.error).toMatchObject({ code: 'conflict' })
			expect(wa.last.closed).toBe(true)
			expect(session.state).toEqual({ kind: 'unpaired' })
		}))

	it('does not save creds that a cancelled socket reports late', () =>
		withSession(async (harness) => {
			const { session, auth, wa } = harness
			await startQr(harness)
			const stale = wa.last
			await session.logout({ force: false })
			stale.ev.emit('creds.update', { me: { id: JID } })
			expect(auth.loadCreds()).toBeNull()
		}))
})

describe('status with connect on a paired account', () => {
	it('reports not connected, without opening a socket, when the creds are missing', () =>
		withSession(
			async ({ session, wa }) => {
				expect(await session.status({ connect: true })).toEqual({ state: { kind: 'paired', jid: JID, pairedAt: 1 }, connected: false })
				expect(wa.sockets).toHaveLength(0)
			},
			(auth) => auth.saveState({ kind: 'paired', jid: JID, pairedAt: 1 }),
		))

	it('reports not connected when the socket closes before it opens, and stays paired', () =>
		withSession(async ({ session, wa }) => {
			const status = session.status({ connect: true })
			await flush()
			wa.last.close(DisconnectReason.connectionClosed)
			expect(await status).toMatchObject({ state: { kind: 'paired' }, connected: false })
			expect(session.state).toMatchObject({ kind: 'paired', jid: JID })
		}, asPaired))

	it('stays paired when the socket closes after it opened', () =>
		withSession(async ({ session, wa }) => {
			const status = session.status({ connect: true })
			await flush()
			wa.last.open()
			expect(await status).toMatchObject({ connected: true })
			wa.last.close(DisconnectReason.connectionClosed)
			await flush()
			expect(session.state).toMatchObject({ kind: 'paired', jid: JID })
		}, asPaired))
})

describe('logout from two callers at once', () => {
	it('lets a forced logout finish while the first one waits for WhatsApp, which then finds nothing left to do', () =>
		withSession(async ({ session, auth, wa }) => {
			const first = outcome(session.logout({ force: false }))
			await flush()
			let answer!: () => void
			wa.last.sendLogout = () => new Promise<void>((resolve) => (answer = resolve))
			wa.last.open()
			await flush()

			expect(await session.logout({ force: true })).toEqual({ state: { kind: 'unpaired' }, unlink: 'forced' })
			answer()
			await flush()
			expect(first.value).toEqual({ state: { kind: 'unpaired' }, unlink: 'requested' })
			expect(auth.loadCreds()).toBeNull()
		}, asPaired))

	it('keeps the device when the second caller cannot send the unlink either', () =>
		withSession(async ({ session, auth, wa }) => {
			const first = outcome(session.logout({ force: false }))
			await flush()
			let answer!: () => void
			wa.last.sendLogout = () => new Promise<void>((resolve) => (answer = resolve))
			wa.last.open()
			await flush()

			await expect(session.logout({ force: false })).rejects.toMatchObject({ code: 'upstream' })
			expect(auth.loadCreds()?.account).toBeDefined()
			answer()
			await flush()
			expect(first.value).toEqual({ state: { kind: 'unpaired' }, unlink: 'requested' })
		}, asPaired))

	it('refuses the unlink when the socket closed between opening and the request', () =>
		withSession(async ({ session, auth, wa }) => {
			const result = outcome(session.logout({ force: false }))
			await flush()
			wa.last.open()
			wa.last.close(DisconnectReason.connectionClosed)
			await flush()
			expect(result.error).toMatchObject({ code: 'upstream' })
			expect(session.state).toMatchObject({ kind: 'paired', jid: JID })
			expect(auth.loadCreds()?.account).toBeDefined()
		}, asPaired))
})

describe('a pairing row without a jid next to linked creds', () => {
	it('recovers to paired with the account in the creds instead of failing the constructor', () =>
		withSession(
			async ({ session, auth }) => {
				expect(session.state).toMatchObject({ kind: 'paired', jid: JID })
				expect(auth.loadState()).toMatchObject({ kind: 'paired', jid: JID })
				expect(auth.loadCreds()?.account).toBeDefined()
			},
			(auth) => {
				auth.saveCreds(linkedCreds())
				auth.saveState({ kind: 'pairing', method: 'qr', startedAt: 1 })
			},
		))
})
