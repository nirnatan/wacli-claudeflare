import { Buffer } from 'node:buffer'
import { derivePairingCodeKey, initAuthCreds } from 'baileys'
import type { AuthenticationState } from 'baileys'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { forgetWaVersion } from '../src/wa/socket-options'

const { createWaSocket } = await vi.importActual<typeof import('../src/wa/socket-options')>('../src/wa/socket-options') // the setup file replaces it with a refusal

const { makeWASocket } = vi.hoisted(() => ({ makeWASocket: vi.fn() }))

vi.mock('baileys', async (importOriginal) => ({ ...(await importOriginal<typeof import('baileys')>()), makeWASocket }))

const SW_JS = 'self.x={"client_revision":1012345678}'

const auth = (): AuthenticationState => ({ creds: initAuthCreds(), keys: { get: () => ({}), set: () => {} } })

const serve = (body: string, status = 200) =>
	vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(body, { status }))

const live = () => new AbortController().signal

beforeEach(() => {
	forgetWaVersion()
})

afterEach(() => {
	vi.restoreAllMocks()
	makeWASocket.mockReset()
})

describe('createWaSocket', () => {
	it('fails at the version stage without building a socket when the version cannot be fetched', async () => {
		serve('unavailable', 503)
		const created = await createWaSocket(auth(), live())
		expect(created).toMatchObject({ ok: false, stage: 'version' })
		expect(makeWASocket).not.toHaveBeenCalled()
	})

	it('builds the socket with the fetched version, the given auth, and no history sync or presence', async () => {
		serve(SW_JS)
		const socket = { end() {} }
		makeWASocket.mockReturnValue(socket)
		const given = auth()
		expect(await createWaSocket(given, live())).toEqual({ ok: true, socket, version: [2, 3000, 1012345678] })

		const [options] = makeWASocket.mock.calls[0] ?? []
		expect(options).toMatchObject({ version: [2, 3000, 1012345678], auth: given, syncFullHistory: false, markOnlineOnConnect: false })
		expect(options.shouldSyncHistoryMessage()).toBe(false)
	})

	it('fails at the socket stage when Baileys throws while building the socket', async () => {
		serve(SW_JS)
		makeWASocket.mockImplementation(() => {
			throw new Error('bad config')
		})
		expect(await createWaSocket(auth(), live())).toEqual({ ok: false, stage: 'socket', error: 'bad config' })
	})

	it("lets Baileys derive the pairing-code key above Cloudflare's PBKDF2 cap", async () => {
		serve(SW_JS)
		makeWASocket.mockReturnValue({})
		await createWaSocket(auth(), live())
		const key = await derivePairingCodeKey('ABCD1234', Buffer.alloc(32, 7))
		expect(key.toString('hex')).toBe('3c9fb561c662b502ca2b9133821b6312ee08f3f57ade2b5e4c15434344af0a36')
	})

	it('gives Baileys a logger that stays silent at every level', async () => {
		serve(SW_JS)
		makeWASocket.mockReturnValue({})
		await createWaSocket(auth(), live())
		const { logger } = makeWASocket.mock.calls[0]?.[0] ?? {}
		const consoleCalls = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method))

		expect(logger.level).toBe('silent')
		expect(logger.child({ class: 'x' })).toBe(logger)
		for (const level of ['trace', 'debug', 'info', 'warn', 'error'] as const) logger[level]({ any: 'thing' }, 'message')
		expect(consoleCalls.flatMap((spy) => spy.mock.calls)).toEqual([])
	})
})
