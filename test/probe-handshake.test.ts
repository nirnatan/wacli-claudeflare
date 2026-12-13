import { DisconnectReason } from 'baileys'
import type { AuthenticationState } from 'baileys'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { probeHandshake } from '../src/wa/handshake'
import type { CreateSocket } from '../src/wa/socket-options'
import { fail, FakeWhatsApp } from './fake-whatsapp'

const TIMEOUT_MS = 5_000

const flush = async () => {
	for (let i = 0; i < 20; i++) await Promise.resolve()
}

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
})

describe('probeHandshake', () => {
	it('reports ok with the WhatsApp version once a pairing ref arrives, then ends the socket', async () => {
		const wa = new FakeWhatsApp()
		const probe = probeHandshake(TIMEOUT_MS, wa.createSocket)
		await flush()
		wa.last.ev.emit('connection.update', { connection: 'connecting' }) // neither a ref nor a close: the probe keeps waiting
		await vi.advanceTimersByTimeAsync(40)
		wa.last.offerQr('ref-1')
		expect(await probe).toEqual({ ok: true, waVersion: [2, 3000, 1], ms: 40 })
		expect(wa.last.closed).toBe(true)
	})

	it('fails at the version stage when the WhatsApp Web version cannot be fetched', async () => {
		const wa = new FakeWhatsApp()
		wa.fetchVersion = fail('sw.js unavailable')
		expect(await probeHandshake(TIMEOUT_MS, wa.createSocket)).toEqual({ ok: false, stage: 'version', error: 'sw.js unavailable', ms: 0 })
		expect(wa.sockets).toHaveLength(0)
	})

	it('fails at the socket stage when the socket cannot be built', async () => {
		const createSocket: CreateSocket = async () => ({ ok: false, stage: 'socket', error: 'bad options' })
		expect(await probeHandshake(TIMEOUT_MS, createSocket)).toEqual({ ok: false, stage: 'socket', error: 'bad options', ms: 0 })
	})

	it('fails at the closed stage with the reason WhatsApp closed the connection', async () => {
		const wa = new FakeWhatsApp()
		const probe = probeHandshake(TIMEOUT_MS, wa.createSocket)
		await flush()
		wa.last.close(DisconnectReason.connectionClosed, 'Connection Closed')
		expect(await probe).toEqual({ ok: false, stage: 'closed', error: 'Connection Closed', ms: 0 })
	})

	it('fails at the closed stage with a generic reason when the close carries no error', async () => {
		const wa = new FakeWhatsApp()
		const probe = probeHandshake(TIMEOUT_MS, wa.createSocket)
		await flush()
		wa.last.end(undefined)
		expect(await probe).toMatchObject({ ok: false, stage: 'closed', error: 'connection closed' })
	})

	it('fails at the timeout stage when nothing arrives, and ends the socket', async () => {
		const wa = new FakeWhatsApp()
		const probe = probeHandshake(TIMEOUT_MS, wa.createSocket)
		await flush()
		await vi.advanceTimersByTimeAsync(TIMEOUT_MS)
		expect(await probe).toEqual({ ok: false, stage: 'timeout', error: `no pairing ref within ${TIMEOUT_MS} ms`, ms: TIMEOUT_MS })
		expect(wa.last.closed).toBe(true)
	})

	it('probes with throwaway credentials and an in-memory key store', async () => {
		let auth!: AuthenticationState
		const wa = new FakeWhatsApp()
		const probe = probeHandshake(TIMEOUT_MS, (given, signal) => {
			auth = given
			return wa.createSocket(given, signal)
		})
		await flush()
		wa.last.offerQr('ref-1')
		await probe

		expect(auth.creds.account).toBeUndefined()
		expect(auth.creds.registered).toBe(false)
		await auth.keys.set({ session: { a: Buffer.from([1, 2]), b: Buffer.from([3]) }, 'pre-key': undefined })
		expect(await auth.keys.get('session', ['a', 'b', 'missing'])).toEqual({ a: Buffer.from([1, 2]), b: Buffer.from([3]) })
		expect(await auth.keys.get('pre-key', ['a'])).toEqual({})
		await auth.keys.set({ session: { a: null } })
		expect(await auth.keys.get('session', ['a', 'b'])).toEqual({ b: Buffer.from([3]) })
	})
})
