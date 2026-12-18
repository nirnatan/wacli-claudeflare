import { Buffer } from 'node:buffer'
import { derivePairingCodeKey, initAuthCreds, makeEventBuffer, proto } from 'baileys'
import type { AuthenticationState } from 'baileys'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createWaSocket, forgetWaVersion, LOGGER_LINES_PER_SOCKET, makeSignalRepository, shouldSyncHistory, socketLogger } from '../src/wa/socket-options'
import { captureLogs } from './helpers'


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

	it('builds the socket with the fetched version, the given auth, history on for the types the plan names, and no presence', async () => {
		serve(SW_JS)
		const socket = { end() {} }
		makeWASocket.mockReturnValue(socket)
		const given = auth()
		expect(await createWaSocket(given, live())).toEqual({ ok: true, socket, version: [2, 3000, 1012345678], logged: { written: 0, dropped: 0 } })

		const [options] = makeWASocket.mock.calls[0] ?? []
		expect(options).toMatchObject({ version: [2, 3000, 1012345678], auth: given, syncFullHistory: false, markOnlineOnConnect: false })
		expect(options.shouldSyncHistoryMessage).toBe(shouldSyncHistory)
		expect(options.makeSignalRepository).toBe(makeSignalRepository) // a LID mapping cache that sets no timer per entry
		expect('getMessage' in options).toBe(false) // an undefined one would replace Baileys' default
	})

	it('gives Baileys the store\'s answer to a retry request when it is given one', async () => {
		serve(SW_JS)
		makeWASocket.mockReturnValue({ end() {} })
		const getMessage = async () => undefined
		await createWaSocket(auth(), live(), { getMessage })
		expect(makeWASocket.mock.calls[0]?.[0].getMessage).toBe(getMessage)
	})

	const { HistorySyncType } = proto.Message
	it.each([
		['INITIAL_BOOTSTRAP', HistorySyncType.INITIAL_BOOTSTRAP, true],
		['INITIAL_STATUS_V3', HistorySyncType.INITIAL_STATUS_V3, true],
		['FULL', HistorySyncType.FULL, false],
		['RECENT', HistorySyncType.RECENT, true],
		['PUSH_NAME', HistorySyncType.PUSH_NAME, true],
		['NON_BLOCKING_DATA', HistorySyncType.NON_BLOCKING_DATA, true],
		['ON_DEMAND', HistorySyncType.ON_DEMAND, true],
	])('processes the history type %s: %j', (_name, syncType, wanted) => {
		expect(shouldSyncHistory({ syncType })).toBe(wanted)
	})

	it('processes no notification that names no type', () => {
		expect(shouldSyncHistory({})).toBe(false)
		expect(shouldSyncHistory({ syncType: null })).toBe(false)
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

	it('gives Baileys a logger of its own per socket, whose tally it returns', async () => {
		serve(SW_JS)
		makeWASocket.mockReturnValue({})
		const lines = captureLogs()
		const created = await createWaSocket(auth(), live())
		const { logger } = makeWASocket.mock.calls[0]?.[0] ?? {}
		logger.warn({ err: new Error('timed out') }, 'failed to send initial passive iq')
		expect(created).toMatchObject({ ok: true, logged: { written: 1, dropped: 0 } })
		expect(lines).toEqual([{ kind: 'dependency', method: 'warn', outcome: 'error', error: { code: 'logger', message: 'failed to send initial passive iq' } }])
	})
})

const line = (method: 'warn' | 'error', message: string) => ({ kind: 'dependency', method, outcome: 'error', error: { code: 'logger', message } })

describe('socketLogger', () => {
	it('writes warn and error as one dependency line each at warn level, with only the message text, and keeps trace, debug and info silent', () => {
		const lines = captureLogs()
		const consoleCalls = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method))
		const tally = { written: 0, dropped: 0 }
		const logger = socketLogger(tally)
		expect(logger.level).toBe('warn') // Baileys compares it with 'trace' and 'debug' only
		for (const level of ['trace', 'debug', 'info'] as const) logger[level]({ any: 'thing' }, 'message')
		logger.warn({ err: new Error('secret stack') }, 'failed to run digest after login') // pino: the object first
		logger.error('Failed to check/upload pre-keys during initialization') // the message alone
		logger.warn('offline preview received', '{"tag":"ib"}') // a second argument that is text is not the message
		logger.error({ node: { attrs: { from: '15550001111@s.whatsapp.net' } } }) // no message: the object is never written
		logger.child({ class: 'ns' }).warn(`Invalid LID-PN mapping: 123@lid, 15550001111@s.whatsapp.net`)
		expect(lines).toEqual([
			line('warn', 'failed to run digest after login'),
			line('error', 'Failed to check/upload pre-keys during initialization'),
			line('warn', 'offline preview received'),
			line('error', '<object>'),
			line('warn', 'Invalid LID-PN mapping: <jid>, <jid>'),
		])
		expect(lines.methods).toEqual(['warn', 'warn', 'warn', 'warn', 'warn']) // never an error-level line: the service cannot tell Baileys' noise from its failures
		expect(tally).toEqual({ written: 5, dropped: 0 }) // a child shares its parent's tally
		expect(consoleCalls.flatMap((spy) => spy.mock.calls)).toEqual([])
	})

	it('writes at most its cap per socket and counts the rest, so a storm cannot fill Workers Logs', () => {
		const lines = captureLogs()
		const tally = { written: 0, dropped: 0 }
		const logger = socketLogger(tally)
		for (let i = 0; i < LOGGER_LINES_PER_SOCKET + 5; i++) logger.error({ i }, 'failed to decrypt message')
		expect(lines).toHaveLength(LOGGER_LINES_PER_SOCKET)
		expect(tally).toEqual({ written: LOGGER_LINES_PER_SOCKET, dropped: 5 })
		socketLogger({ written: 0, dropped: 0 }).warn('a new socket has its own cap')
		expect(lines).toHaveLength(LOGGER_LINES_PER_SOCKET + 1)
	})

	it('writes the warning Baileys\' own event buffer gives when it flushes itself after 30 s', () => {
		vi.useFakeTimers()
		try {
			const lines = captureLogs()
			const ev = makeEventBuffer(socketLogger({ written: 0, dropped: 0 }))
			ev.buffer()
			vi.advanceTimersByTime(30_000)
			expect(lines).toEqual([line('warn', 'Buffer timeout reached, auto-flushing')])
		} finally {
			vi.useRealTimers()
		}
	})
})
