import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { DisconnectReason } from 'baileys'
import * as v from 'valibot'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineCommand } from '../src/commands/define'
import type { Account } from '../src/gateway'
import { commandLine, connectLine, log, MAX_MESSAGE_LENGTH, pairingKeyLine, pairingLine, realConsole, redact, sessionLog, unexpectedLine } from '../src/log'
import type { LogLine } from '../src/log'
import { SETTLE_MS } from '../src/wa/connection'
import type { ConnectionEnded } from '../src/wa/connection'
import { SessionError } from '../src/wa/errors'
import { CONNECT_WAIT_MS, PAIRING_DEADLINE_MS, Session } from '../src/wa/session'
import { fail, FakeWhatsApp } from './fake-whatsapp'
import { api, asPages, captureLogs, flush, JID, later, linkedCreds, noHooks, seedAccount, seedPaired, useFake, withStore } from './helpers'
import { PAGES_CALLER } from '../src/scopes'

const outboundCommand = vi.hoisted(() => ({ current: undefined as unknown }))

vi.mock('../src/commands/registry', async (original) => {
	const real = await original<typeof import('../src/commands/registry')>()
	return { ...real, commandNamed: (name: string) => (name === 'test.outbound' ? outboundCommand.current : real.commandNamed(name as never)) }
})

const getStatus = (account: string) => api(`/v1/accounts/${account}/status`)
const startPairing = (body: unknown, account: string) => asPages(account, 'auth.start', body)
const logout = (account: string) => asPages(account, 'auth.logout')

afterEach(() => {
	vi.restoreAllMocks()
})

const HEX_TOKEN = 'a3f9'.repeat(16)
const KEY = 'q83vEjRWeJq8ze8SNFZ4mrzN7xI0VniavM3vEjRWeJo='

describe('redact', () => {
	it.each([
		['a JID', 'no session for 15550001111:7@s.whatsapp.net here', 'no session for <jid> here'],
		['a group JID with letters', 'left 120363-abc.def@g.us', 'left <jid>'],
		['a LID JID', 'mapped 81234@lid', 'mapped <jid>'],
		['a run of 7 or more digits', 'phone 972501234567, port 8080, 1234567', 'phone <digits>, port 8080, <digits>'],
		['a number with spaces', 'phone +972 50 123 4567 failed', 'phone <digits> failed'],
		['a number with hyphens', 'phone 972-50-123-4567 failed', 'phone <digits> failed'],
		['a number with dots', 'phone 972.50.123.4567 failed', 'phone <digits> failed'],
		['a number with parentheses', 'phone +972 (50) 123-4567 failed', 'phone <digits> failed'],
		['a pairing code', 'code K7M2Q9XZ issued', 'code <code> issued'],
		['a pairing code with a hyphen', 'code ABCD-EFGH issued', 'code <code> issued'],
		['QR text', `qr 2@AbCdEfGhIjKlMnOp12,${KEY},${KEY}`, 'qr 2@<secret>,<secret>,<secret>'],
		['a hex bearer token', `Bearer ${HEX_TOKEN} rejected`, 'Bearer <secret> rejected'],
		['base64 key material in a JSON parse error', `Unexpected token in JSON at "{"noiseKey":"${KEY}"`, 'Unexpected token in JSON at "{"noiseKey":"<secret>"'],
		['short digit groups', 'version 2.3000.1, code 123456', 'version 2.3000.1, code 123456'],
		['text with nothing to mask', 'could not fetch the WhatsApp Web version: sw.js unavailable', 'could not fetch the WhatsApp Web version: sw.js unavailable'],
	])('masks %s', (_case, input, output) => {
		expect(redact(input)).toBe(output)
	})

	it.each(['s.whatsapp.net', 'c.us', 'g.us', 'lid', 'hosted', 'hosted.lid', 'broadcast', 'newsletter', 'bot'])('masks a JID ending in @%s', (server) => {
		expect(redact(`no session for 15550001111:7@${server} here`)).toBe('no session for <jid> here')
	})

	it('cuts a long message and marks the cut', () => {
		expect(redact('x '.repeat(MAX_MESSAGE_LENGTH))).toBe(`${'x '.repeat(MAX_MESSAGE_LENGTH / 2)}…`)
	})

	it('keeps a message of exactly the limit whole', () => {
		expect(redact('y '.repeat(MAX_MESSAGE_LENGTH / 2))).toHaveLength(MAX_MESSAGE_LENGTH)
	})

	it('masks before cutting, so a JID on the boundary leaves no piece of it', () => {
		const text = `${'z '.repeat(MAX_MESSAGE_LENGTH / 2 - 3)} 15550001111@s.whatsapp.net`
		expect(redact(text)).toBe(`${'z '.repeat(MAX_MESSAGE_LENGTH / 2 - 3)} <jid>`)
	})

	it.each([
		['word characters with no @', 'a'.repeat(100_000)],
		['digit groups', '1 '.repeat(50_000)],
		['near-JIDs', 'a.b:c-'.repeat(16_000) + '@x'],
	])('finishes 100,000 characters of %s quickly', (_case, text) => {
		const startedAt = performance.now()
		redact(text)
		expect(performance.now() - startedAt).toBeLessThan(20)
	})
})

describe('log', () => {
	it('writes a success line with exactly its fields, to console.log', () => {
		const lines = captureLogs()
		log(commandLine('acct', 'auth.status', 12))
		expect(lines).toEqual([{ kind: 'command', name: 'auth.status', account: 'acct', outcome: 'ok', durationMs: 12 }])
		expect(lines.methods).toEqual(['log'])
	})

	it.each([
		['a bad parameter', commandLine('a', 'auth.start', 1, { code: 'params', message: 'm' }), 'warn'],
		['a refused command', commandLine('a', 'auth.start', 1, { code: 'forbidden', message: 'm' }), 'warn'],
		['an id nothing has', commandLine('a', 'chats.get', 1, { code: 'not_found', message: 'm' }), 'warn'],
		['a conflict', commandLine('a', 'auth.start', 1, { code: 'conflict', message: 'm' }), 'warn'],
		['an upstream failure', commandLine('a', 'auth.start', 1, { code: 'upstream', message: 'm' }), 'error'],
		['a command timeout', commandLine('a', 'auth.start', 1, { code: 'timeout', message: 'm' }), 'error'],
		['an internal failure', commandLine('a', 'auth.start', 1, { code: 'internal', message: 'm' }), 'error'],
		['a cancelled pairing', pairingLine('a', { type: 'pairing', method: 'qr', durationMs: 1, failure: new SessionError('conflict', 'm') }), 'warn'],
		['a pairing that timed out', pairingLine('a', { type: 'pairing', method: 'qr', durationMs: 1, failure: new SessionError('timeout', 'm') }), 'error'],
		['a pairing WhatsApp ended', pairingLine('a', { type: 'pairing', method: 'code', durationMs: 1, failure: new SessionError('upstream', 'm') }), 'error'],
		['a linked pairing', pairingLine('a', { type: 'pairing', method: 'code', durationMs: 1 }), 'log'],
		['a failed connection', connectLine('a', { type: 'ended', openedBy: 'status', ending: 'failed', durationMs: 1, message: 'm' }), 'error'],
		['an unexpected error in a page', unexpectedLine('page', 'm'), 'error'],
		['an unexpected error in the API', unexpectedLine('api', 'm'), 'error'],
		['a pairing key that matched', pairingKeyLine('a', { ok: true, ms: 1, capped: true }), 'log'],
		['a pairing key that failed', pairingKeyLine('a', { ok: false, ms: 1, capped: true, error: 'm' }), 'error'],
		['a pairing key check that failed before it ran', pairingKeyLine('a', { ok: false, error: 'm' }), 'error'],
	] as const)('writes %s at level %s', (_case, line, method) => {
		const lines = captureLogs()
		log(line)
		expect(lines.methods).toEqual([method])
	})

	it('redacts every string field, not only the message', () => {
		const lines = captureLogs()
		log(commandLine('acct', `x${JID}`, 1, { code: 'params', message: 'phone +972 50 123 4567' }))
		log(unexpectedLine('page', `no session for ${JID}`))
		expect(lines).toEqual([
			{ kind: 'command', name: '<jid>', account: 'acct', outcome: 'error', durationMs: 1, error: { code: 'params', message: 'phone <digits>' } },
			{ kind: 'unexpected', surface: 'page', outcome: 'error', error: { code: 'internal', message: 'no session for <jid>' } },
		])
	})

	it('never throws, even for a line whose serialization throws', () => {
		const lines = captureLogs()
		const line: LogLine = commandLine('acct', 'auth.status', 1)
		Object.defineProperty(line, 'name', { enumerable: true, get: () => { throw new Error('boom') } })
		expect(() => log(line)).not.toThrow()
		expect(lines).toEqual([])
	})

	it('never throws when the console does', () => {
		vi.spyOn(realConsole, 'error').mockImplementation(() => {
			throw new Error('console is gone')
		})
		expect(() => log(unexpectedLine('page', 'm'))).not.toThrow()
	})
})

describe('connectLine', () => {
	const ended = (fields: Partial<ConnectionEnded>): ConnectionEnded => ({ type: 'ended', openedBy: 'status', ending: 'cancelled', durationMs: 30_040, message: 'why', ...fields })
	const ok = { outcome: 'ok' } as const
	const failed = (code: string) => ({ outcome: 'error', error: { code, message: 'why' } })

	it.each([
		['settled after it opened', { ending: 'cancelled', openMs: 40 }, ok],
		['cancelled before it opened', { ending: 'cancelled', openedBy: 'pairing' }, ok],
		['our own unlink', { ending: 'loggedOut', openedBy: 'logout', openMs: 40 }, ok],
		['closed by WhatsApp after it opened', { ending: 'closed', openMs: 40 }, ok],
		['closed by WhatsApp before it opened', { ending: 'closed' }, failed('closed')],
		['revoked by WhatsApp after it opened', { ending: 'revoked', openMs: 40 }, failed('revoked')],
		['the handover after a pairing', { ending: 'restartRequired', openedBy: 'pairing' }, ok],
		['a second restart request after the handover', { ending: 'restartRequired', openedBy: 'pairingRestart' }, failed('restartRequired')],
		['a restart request on a status connection', { ending: 'restartRequired', openMs: 40 }, failed('restartRequired')],
		['an unlink that could not be sent', { ending: 'unlinkFailed', openedBy: 'logout', openMs: 40 }, failed('unlinkFailed')],
		['a socket that could not be built', { ending: 'failed' }, failed('failed')],
		['an attempt that did not open in time', { ending: 'timeout' }, failed('timeout')],
	] as const)('logs %s with its ending', (_case, fields, outcome) => {
		const { openedBy, ending, openMs } = ended(fields)
		expect(connectLine('acct', ended(fields))).toEqual({ kind: 'connect', openedBy, ending, account: 'acct', ...(openMs === undefined ? {} : { openMs }), durationMs: 30_040, ...outcome })
	})
})

describe('command lines through the Worker', () => {
	it('logs one ok line for a successful command', async () => {
		const lines = captureLogs()
		expect((await getStatus('logs-ok')).status).toBe(200)
		expect(lines).toEqual([{ kind: 'command', name: 'account.status', account: 'logs-ok', outcome: 'ok', durationMs: expect.any(Number) }])
		expect(lines.methods).toEqual(['log'])
	})

	it('logs a bad parameter as a warning, without the parameter', async () => {
		const lines = captureLogs()
		expect((await startPairing({ method: 'code', phone: 'secret-phone' }, 'logs-params')).status).toBe(400)
		expect(lines).toEqual([
			{ kind: 'command', name: 'auth.start', account: 'logs-params', outcome: 'error', durationMs: expect.any(Number), error: { code: 'params', message: 'phone must be 7 to 15 digits with the country code' } },
		])
		expect(lines.methods).toEqual(['warn'])
	})

	it('logs a refused command as a warning', async () => {
		outboundCommand.current = defineCommand({ effect: 'outbound', params: v.object({}), run: async () => ({}) })
		const lines = captureLogs()
		const result = await runInDurableObject(env.ACCOUNT.getByName('logs-refused'), (account: Account) => account.execute('test.outbound' as never, {}, PAGES_CALLER))
		expect(result).toMatchObject({ ok: false, code: 'forbidden' })
		expect(lines).toEqual([{ kind: 'command', name: 'test.outbound', account: 'logs-refused', outcome: 'error', durationMs: expect.any(Number), error: { code: 'forbidden', message: expect.stringContaining('sending is turned off') } }])
		expect(lines.methods).toEqual(['warn'])
	})

	it('logs a session conflict as a warning', async () => {
		await seedPaired('logs-session')
		const lines = captureLogs()
		expect((await startPairing({ method: 'qr' }, 'logs-session')).status).toBe(409)
		expect(lines).toEqual([
			{ kind: 'command', name: 'auth.start', account: 'logs-session', outcome: 'error', durationMs: expect.any(Number), error: { code: 'conflict', message: 'already paired; run auth.logout first' } },
		])
		expect(lines.methods).toEqual(['warn'])
	})

	it('logs an unexpected throw as an internal error, with the real cause', async () => {
		await seedAccount('logs-throw', (store, sql) => {
			store.saveState({ kind: 'paired', jid: JID, pairedAt: 1 })
			sql.run('INSERT INTO auth_creds (id, creds, updated_at) VALUES (1, ?, 0)', 'not json')
		})
		const lines = captureLogs()
		const res = await logout('logs-throw')
		expect(await res.json()).toEqual({ error: { code: 'internal', message: 'internal error' } })
		expect(lines).toEqual([{ kind: 'command', name: 'auth.logout', account: 'logs-throw', outcome: 'error', durationMs: expect.any(Number), error: { code: 'internal', message: expect.stringContaining('JSON') } }])
		expect(lines.methods).toEqual(['error'])
	})

	it.each([
		['a number', 7, '<number>'],
		['an object whose toString is null', { toString: null }, '<object>'],
	])('logs a command name an RPC caller sent as %s by its type', async (_case, name, logged) => {
		const lines = captureLogs()
		const result = await runInDurableObject(env.ACCOUNT.getByName('logs-rpc-name'), (account: Account) => account.execute(name as never, {}, PAGES_CALLER))
		expect(result).toMatchObject({ ok: false })
		expect(lines).toEqual([expect.objectContaining({ kind: 'command', name: logged })])
	})

	it('returns the command result even when the line cannot be written', async () => {
		vi.spyOn(realConsole, 'warn').mockImplementation(() => {
			throw new Error('console is gone')
		})
		const result = await runInDurableObject(env.ACCOUNT.getByName('logs-broken-console'), (account: Account) => account.execute('auth.status', { connect: 'yes' }, PAGES_CALLER))
		expect(result).toEqual({ ok: false, code: 'params', error: 'connect must be a boolean' })
	})

	it('times a command and its failed connection on the clock, and masks a JID in the failure', async () => {
		await seedPaired('logs-slow')
		await runInDurableObject(env.ACCOUNT.getByName('logs-slow'), async (account: Account) => {
			vi.useFakeTimers()
			try {
				const wa = new FakeWhatsApp()
				wa.fetchVersion = () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error(`down for ${JID}`)), 60))
				account.createSocket = wa.createSocket
				const lines = captureLogs()
				const status = account.execute('auth.status', { connect: true }, PAGES_CALLER)
				await flush()
				await vi.advanceTimersByTimeAsync(60)
				expect(await status).toMatchObject({ ok: true, value: { connected: false } })
				expect(lines).toEqual([
					{ kind: 'connect', openedBy: 'status', ending: 'failed', account: 'logs-slow', outcome: 'error', durationMs: 60, error: { code: 'failed', message: 'could not fetch the WhatsApp Web version: down for <jid>' } },
					{ kind: 'command', name: 'auth.status', account: 'logs-slow', outcome: 'ok', durationMs: 60 },
				])
			} finally {
				vi.useRealTimers()
			}
		})
	})
})

describe('the account name', () => {
	it('is readable inside an object made with getByName', async () => {
		expect(await runInDurableObject(env.ACCOUNT.getByName('named-acct'), (_account, state) => state.id.name)).toBe('named-acct')
		const lines = captureLogs()
		await runInDurableObject(env.ACCOUNT.getByName('named-acct'), (account: Account) => account.execute('auth.status', {}, PAGES_CALLER))
		expect(lines[0]).toMatchObject({ account: 'named-acct' })
	})

	it('falls back to "unnamed" for an object made without a name', async () => {
		const lines = captureLogs()
		const stub = env.ACCOUNT.get(env.ACCOUNT.newUniqueId())
		await runInDurableObject(stub, (account: Account) => account.execute('auth.status', {}, PAGES_CALLER))
		expect(lines[0]).toMatchObject({ account: 'unnamed' })
	})
})

describe('handshake lines', () => {
	const pairingKeyOk = (account: string) => ({ kind: 'pairingKey', account, capped: true, durationMs: expect.any(Number), outcome: 'ok' })
	const protobufOk = (account: string) => ({ kind: 'protobuf', account, outcome: 'ok' }) // the account installs the buffer shim, so the probe passes where workerd has the bug

	it('logs an ok connect line opened by handshake when a pairing ref arrives', async () => {
		const wa = new FakeWhatsApp()
		await useFake('hs-ok', wa, (socket) => later(() => socket.offerQr('ref-1')))
		const lines = captureLogs()
		expect((await env.ACCOUNT.getByName('hs-ok').handshake()).ok).toBe(true)
		expect(lines).toEqual([{ kind: 'connect', openedBy: 'handshake', ending: 'cancelled', account: 'hs-ok', outcome: 'ok', durationMs: expect.any(Number) }, pairingKeyOk('hs-ok'), protobufOk('hs-ok')])
	})

	it('logs a failed line when the version cannot be fetched', async () => {
		const wa = new FakeWhatsApp()
		wa.fetchVersion = fail('sw.js unavailable')
		await useFake('hs-fail', wa)
		const lines = captureLogs()
		expect((await env.ACCOUNT.getByName('hs-fail').handshake()).ok).toBe(false)
		expect(lines).toEqual([{ kind: 'connect', openedBy: 'handshake', ending: 'failed', account: 'hs-fail', outcome: 'error', durationMs: expect.any(Number), error: { code: 'failed', message: 'sw.js unavailable' } }, pairingKeyOk('hs-fail'), protobufOk('hs-fail')])
		expect(lines.methods).toEqual(['error', 'log', 'log'])
	})

	it('logs a timeout when no pairing ref comes in time', () =>
		runInDurableObject(env.ACCOUNT.getByName('hs-slow'), async (account: Account) => {
			vi.useFakeTimers()
			try {
				account.createSocket = new FakeWhatsApp().createSocket
				const lines = captureLogs()
				const probe = account.handshake()
				await flush()
				await vi.advanceTimersByTimeAsync(25_000)
				await probe
				expect(lines).toEqual([{ kind: 'connect', openedBy: 'handshake', ending: 'timeout', account: 'hs-slow', outcome: 'error', durationMs: 25_000, error: { code: 'timeout', message: 'no pairing ref within 25000 ms' } }, pairingKeyOk('hs-slow'), protobufOk('hs-slow')])
			} finally {
				vi.useRealTimers()
			}
		}))
})

describe('connect and pairing lines from a session', () => {
	beforeEach(() => {
		vi.useFakeTimers()
	})
	afterEach(() => {
		vi.useRealTimers()
	})

	const withSession = <T>(body: (session: Session, wa: FakeWhatsApp, lines: ReturnType<typeof captureLogs>) => Promise<T>, paired = true) =>
		withStore((auth) => {
			if (paired) {
				auth.saveCreds(linkedCreds())
				auth.saveState({ kind: 'paired', jid: JID, pairedAt: 1 })
			}
			const wa = new FakeWhatsApp()
			return body(new Session(auth, wa.createSocket, sessionLog('acct'), noHooks), wa, captureLogs())
		})

	const connected = async (session: Session, wa: FakeWhatsApp, openAfterMs = 0) => {
		const status = session.status({ connect: true })
		await flush()
		await vi.advanceTimersByTimeAsync(openAfterMs)
		wa.last.open()
		expect(await status).toMatchObject({ connected: true })
	}

	const startQr = async (session: Session, wa: FakeWhatsApp) => {
		const started = session.start({ method: 'qr' })
		await flush()
		wa.last.offerQr('QR-1')
		await started
	}

	it('logs the time to open and the whole life of the attempt once it ends', () =>
		withSession(async (session, wa, lines) => {
			await connected(session, wa, 40)
			expect(lines).toEqual([])
			await vi.advanceTimersByTimeAsync(SETTLE_MS)
			expect(lines).toEqual([{ kind: 'connect', openedBy: 'status', ending: 'cancelled', account: 'acct', outcome: 'ok', openMs: 40, durationMs: 40 + SETTLE_MS }])
		}))

	it('logs a session WhatsApp revoked as an error, and the state becomes revoked', () =>
		withSession(async (session, wa, lines) => {
			await connected(session, wa, 40)
			await vi.advanceTimersByTimeAsync(1_000)
			wa.last.close(DisconnectReason.loggedOut, 'Connection Failure')
			await flush()
			expect(session.state).toMatchObject({ kind: 'revoked' })
			expect(lines).toEqual([{ kind: 'connect', openedBy: 'status', ending: 'revoked', account: 'acct', outcome: 'error', openMs: 40, durationMs: 1_040, error: { code: 'revoked', message: 'Connection Failure' } }])
			expect(lines.methods).toEqual(['error'])
		}))

	it('logs a restart request on a status connection as an error', () =>
		withSession(async (session, wa, lines) => {
			await connected(session, wa)
			wa.last.close(DisconnectReason.restartRequired, 'Restart Required')
			await flush()
			expect(lines).toEqual([{ kind: 'connect', openedBy: 'status', ending: 'restartRequired', account: 'acct', outcome: 'error', openMs: 0, durationMs: 0, error: { code: 'restartRequired', message: 'Restart Required' } }])
		}))

	it('logs an opened attempt that WhatsApp then closes as ok', () =>
		withSession(async (session, wa, lines) => {
			await connected(session, wa)
			wa.last.close(DisconnectReason.connectionClosed)
			await flush()
			expect(lines).toEqual([{ kind: 'connect', openedBy: 'status', ending: 'closed', account: 'acct', outcome: 'ok', openMs: 0, durationMs: 0 }])
		}))

	it('logs a close before it opened as an error with a masked message', () =>
		withSession(async (session, wa, lines) => {
			const status = session.status({ connect: true })
			await flush()
			wa.last.close(DisconnectReason.connectionClosed, `stream errored for ${JID}`)
			await status
			expect(lines).toEqual([{ kind: 'connect', openedBy: 'status', ending: 'closed', account: 'acct', outcome: 'error', durationMs: 0, error: { code: 'closed', message: 'stream errored for <jid>' } }])
		}))

	it('logs a connect that does not open in time as a timeout', () =>
		withSession(async (session, _wa, lines) => {
			const status = session.status({ connect: true })
			await vi.advanceTimersByTimeAsync(CONNECT_WAIT_MS)
			expect(await status).toMatchObject({ connected: false })
			expect(lines).toEqual([{ kind: 'connect', openedBy: 'status', ending: 'timeout', account: 'acct', outcome: 'error', durationMs: CONNECT_WAIT_MS, error: { code: 'timeout', message: `did not open within ${CONNECT_WAIT_MS} ms` } }])
		}))

	it('logs a socket that cannot be built as failed', () =>
		withSession(async (session, wa, lines) => {
			wa.fetchVersion = fail('sw.js unavailable')
			await session.status({ connect: true })
			expect(lines).toEqual([{ kind: 'connect', openedBy: 'status', ending: 'failed', account: 'acct', outcome: 'error', durationMs: 0, error: { code: 'failed', message: 'could not fetch the WhatsApp Web version: sw.js unavailable' } }])
		}))

	it('logs our own unlink as loggedOut and ok', () =>
		withSession(async (session, wa, lines) => {
			const done = session.logout({ force: false })
			await flush()
			wa.last.open()
			await done
			expect(lines).toEqual([{ kind: 'connect', openedBy: 'logout', ending: 'loggedOut', account: 'acct', outcome: 'ok', openMs: 0, durationMs: 0 }])
		}))

	it('logs an unlink that could not be sent as a failure with its reason', () =>
		withSession(async (session, wa, lines) => {
			const done = session.logout({ force: false }).catch((err: unknown) => err)
			await flush()
			wa.last.sendLogout = fail('socket hung up')
			wa.last.open()
			expect(await done).toMatchObject({ code: 'upstream' })
			expect(lines).toEqual([{ kind: 'connect', openedBy: 'logout', ending: 'unlinkFailed', account: 'acct', outcome: 'error', openMs: 0, durationMs: 0, error: { code: 'unlinkFailed', message: 'could not send the unlink request: socket hung up' } }])
		}))

	it('names the connection by what opened it, when a logout reuses a status connection', () =>
		withSession(async (session, wa, lines) => {
			await connected(session, wa)
			expect(await session.logout({ force: false })).toMatchObject({ unlink: 'requested' })
			expect(lines).toEqual([{ kind: 'connect', openedBy: 'status', ending: 'loggedOut', account: 'acct', outcome: 'ok', openMs: 0, durationMs: 0 }])
		}))

	it('logs a pairing that links as ok, with its method and its whole duration', () =>
		withSession(async (session, wa, lines) => {
			await startQr(session, wa)
			await vi.advanceTimersByTimeAsync(5_000)
			wa.last.accept(JID)
			wa.last.close(DisconnectReason.restartRequired)
			await flush()
			await vi.advanceTimersByTimeAsync(1_000)
			wa.last.open()
			expect(lines).toEqual([
				{ kind: 'connect', openedBy: 'pairing', ending: 'restartRequired', account: 'acct', outcome: 'ok', durationMs: 5_000 },
				{ kind: 'pairing', method: 'qr', account: 'acct', outcome: 'ok', durationMs: 6_000 },
			])
		}, false))

	it('logs a pairing that WhatsApp asks to restart twice as failed, and the second restart as an error', () =>
		withSession(async (session, wa, lines) => {
			await startQr(session, wa)
			wa.last.accept(JID)
			wa.last.close(DisconnectReason.restartRequired)
			await flush()
			await vi.advanceTimersByTimeAsync(2_000)
			wa.last.close(DisconnectReason.restartRequired, 'Restart Required')
			await flush()
			expect(lines).toEqual([
				{ kind: 'connect', openedBy: 'pairing', ending: 'restartRequired', account: 'acct', outcome: 'ok', durationMs: 0 },
				{ kind: 'connect', openedBy: 'pairingRestart', ending: 'restartRequired', account: 'acct', outcome: 'error', durationMs: 2_000, error: { code: 'restartRequired', message: 'Restart Required' } },
				{ kind: 'pairing', method: 'qr', account: 'acct', outcome: 'error', durationMs: 2_000, error: { code: 'upstream', message: 'Restart Required' } },
			])
			expect(lines.methods).toEqual(['log', 'error', 'error'])
		}, false))

	it('logs a pairing that hits its deadline as timed out, and carries the reason into the connection line', () =>
		withSession(async (session, wa, lines) => {
			await startQr(session, wa)
			await vi.advanceTimersByTimeAsync(PAIRING_DEADLINE_MS)
			expect(lines).toEqual([
				{ kind: 'pairing', method: 'qr', account: 'acct', outcome: 'error', durationMs: PAIRING_DEADLINE_MS, error: { code: 'timeout', message: 'pairing timed out' } },
				{ kind: 'connect', openedBy: 'pairing', ending: 'timeout', account: 'acct', outcome: 'error', durationMs: PAIRING_DEADLINE_MS, error: { code: 'timeout', message: 'pairing timed out' } },
			])
		}, false))

	it('logs a pairing code that WhatsApp refuses as an upstream failure, with the code method', () =>
		withSession(async (session, wa, lines) => {
			const started = session.start({ method: 'code', phone: '15550001111' }).catch(() => {})
			await flush()
			wa.last.sendPairingRequest = fail('bad request')
			wa.last.offerQr('ref-1')
			await started
			await flush()
			expect(lines).toEqual([
				{ kind: 'pairing', method: 'code', account: 'acct', outcome: 'error', durationMs: 0, error: { code: 'upstream', message: 'bad request' } },
				{ kind: 'connect', openedBy: 'pairing', ending: 'failed', account: 'acct', outcome: 'error', durationMs: 0, error: { code: 'failed', message: 'bad request' } },
			])
		}, false))

	it('logs a pairing cancelled while the socket is still being built as a warning, and the connection as cancelled', () =>
		withSession(async (session, wa, lines) => {
			wa.fetchVersion = (signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))
			const started = session.start({ method: 'qr' }).catch(() => {})
			await flush()
			await session.logout({ force: false })
			await started
			await flush()
			expect(lines).toEqual([
				{ kind: 'pairing', method: 'qr', account: 'acct', outcome: 'error', durationMs: 0, error: { code: 'conflict', message: 'pairing cancelled by logout' } },
				{ kind: 'connect', openedBy: 'pairing', ending: 'cancelled', account: 'acct', outcome: 'ok', durationMs: 0 },
			])
			expect(lines.methods).toEqual(['warn', 'log'])
		}, false))
})

describe('what is never logged', () => {
	const QR = 'QR-SECRET-TEXT-1@abc'
	const PLANTED_KEY = 'q83vEjRWeJq8ze8SNFZ4mrzN7xI0VniavM3vEjRWeJo='
	const SPACED = '+972 50 123 4567'
	const SHORT_KEY = 'q83vEjRWeJq8ze8SNFZ4'
	const SECRETS = ['test-token', QR, 'ABCD1234', 'K7M2Q9XZ', PLANTED_KEY, SHORT_KEY, SPACED, '972501234567', '501234567', '123-45', '15550001111', 's.whatsapp.net', 'secret-param']

	const expectNoSecret = (lines: unknown[]) => {
		const written = JSON.stringify(lines)
		for (const secret of SECRETS) expect(written, secret).not.toContain(secret)
	}

	it('keeps the token, QR, pairing code, phone number, JID and parameters out of every line of a full pairing', async () => {
		const wa = new FakeWhatsApp()
		const account = 'leak-check'
		await useFake(account, wa, (socket) => later(() => (wa.sockets.length === 1 ? socket.offerQr(QR) : socket.open())))
		const lines = captureLogs()

		const started = await startPairing({ method: 'code', phone: '+972 (50) 123-45.67' }, account)
		expect(await started.json()).toEqual({ method: 'code', code: 'ABCD1234' })
		await runInDurableObject(env.ACCOUNT.getByName(account), () => {
			wa.last.accept(JID)
			wa.last.close(DisconnectReason.restartRequired)
		})
		await vi.waitFor(async () => expect(await (await getStatus(account)).json()).toMatchObject({ whatsapp: 'linked' }), { timeout: 10_000 }) // one status request took up to 640 ms beside the other test files, and the default gives the whole wait 1 s

		expect(lines.map((line) => line.kind)).toEqual(expect.arrayContaining(['command', 'connect', 'pairing']))
		expectNoSecret(lines)
	})

	it('keeps them out of the failure paths too', async () => {
		const lines = captureLogs()

		await startPairing({ method: 'code', phone: `${SPACED} x` }, 'leak-params')

		outboundCommand.current = defineCommand({ effect: 'outbound', params: v.object({}), run: async () => ({}) })
		await runInDurableObject(env.ACCOUNT.getByName('leak-refused'), (account: Account) => account.execute('test.outbound' as never, { phone: SPACED, note: 'secret-param' }, PAGES_CALLER))

		await seedPaired('leak-session')
		await startPairing({ method: 'code', phone: SPACED }, 'leak-session')

		const wa = new FakeWhatsApp()
		await useFake('leak-upstream', wa, (socket) => {
			socket.sendPairingRequest = fail(`no route to ${JID} for ${SPACED}, code K7M2Q9XZ`)
			later(() => socket.offerQr(QR))
		})
		expect((await startPairing({ method: 'code', phone: SPACED }, 'leak-upstream')).status).toBe(502)

		await seedAccount('leak-throw', (store, sql) => {
			store.saveState({ kind: 'paired', jid: JID, pairedAt: 1 })
			sql.run('INSERT INTO auth_creds (id, creds, updated_at) VALUES (1, ?, 0)', SHORT_KEY) // V8 quotes a short input whole
		})
		expect((await logout('leak-throw')).status).toBe(500)

		expect(lines.map((line) => (line.error as { code: string } | undefined)?.code)).toEqual(expect.arrayContaining(['params', 'forbidden', 'conflict', 'upstream', 'internal']))
		expect(lines.find((line) => line.account === 'leak-upstream' && line.kind === 'command')).toMatchObject({ error: { message: 'no route to <jid> for <digits>, code <code>' } })
		expect(lines.find((line) => line.account === 'leak-throw')).toMatchObject({ error: { message: expect.stringContaining('<secret>') } })
		expectNoSecret(lines)
	})
})
