import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { DisconnectReason } from 'baileys'
import * as v from 'valibot'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineCommand } from '../src/commands/define'
import type { Account } from '../src/gateway'
import { log, logConnect, MAX_MESSAGE_LENGTH, redact } from '../src/log'
import { SETTLE_MS } from '../src/wa/connection'
import { CONNECT_WAIT_MS, Session } from '../src/wa/session'
import { fail, FakeWhatsApp } from './fake-whatsapp'
import { api, captureLogs, flush, JID, later, linkedCreds, seedAccount, seedPaired, useFake, withStore } from './helpers'

const outboundCommand = vi.hoisted(() => ({ current: undefined as unknown }))

vi.mock('../src/commands/registry', async (original) => {
	const real = await original<typeof import('../src/commands/registry')>()
	return { ...real, commandNamed: (name: string) => (name === 'test.outbound' ? outboundCommand.current : real.commandNamed(name as never)) }
})

const command = (name: string, body: unknown, account: string) => api(`/v1/accounts/${account}/commands/${name}`, { method: 'POST', body: JSON.stringify(body) })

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
		log({ kind: 'command', name: 'auth.status', account: 'acct', outcome: 'ok', durationMs: 12 })
		expect(lines).toEqual([{ kind: 'command', name: 'auth.status', account: 'acct', outcome: 'ok', durationMs: 12 }])
		expect(lines.methods).toEqual(['log'])
	})

	it('writes a failure line with its code and a redacted message, to console.error', () => {
		const lines = captureLogs()
		log({ kind: 'command', name: 'auth.start', account: 'acct', outcome: 'error', durationMs: 3, error: { code: 'internal', message: `boom ${JID} ${'9'.repeat(10)}` } })
		expect(lines).toEqual([{ kind: 'command', name: 'auth.start', account: 'acct', outcome: 'error', durationMs: 3, error: { code: 'internal', message: 'boom <jid> <digits>' } }])
		expect(lines.methods).toEqual(['error'])
	})

	it('redacts a command name an RPC caller made up, even a non-string one', () => {
		const lines = captureLogs()
		log({ kind: 'command', name: 'x15550001111@s.whatsapp.net', account: 'a', outcome: 'ok', durationMs: 0 })
		log({ kind: 'command', name: { evil: 1 } as unknown as string, account: 'a', outcome: 'ok', durationMs: 0 })
		expect(lines.map((line) => line.name)).toEqual(['<jid>', '[object Object]'])
	})
})

describe('logConnect', () => {
	const base = { account: 'acct', name: 'status', durationMs: 5 } as const

	it.each([
		['an attempt that opened', { ending: 'cancelled', opened: true }, 'ok'],
		['a remote close after it opened', { ending: 'loggedOut', opened: true }, 'ok'],
		['the handover after a pairing', { ending: 'restartRequired', opened: false }, 'ok'],
		['an attempt that never opened', { ending: 'closed', opened: false }, 'error'],
	] as const)('logs %s as %s', (_case, input, outcome) => {
		const lines = captureLogs()
		logConnect({ ...base, ...input })
		expect(lines).toHaveLength(1)
		expect(lines[0]).toMatchObject({ kind: 'connect', name: 'status', ending: input.ending, outcome })
	})

	it('names the ending as the error code, with the message or a default', () => {
		const lines = captureLogs()
		logConnect({ ...base, ending: 'failed', opened: false, message: 'no route' })
		logConnect({ ...base, ending: 'cancelled', opened: false })
		expect(lines.map((line) => line.error)).toEqual([
			{ code: 'failed', message: 'no route' },
			{ code: 'cancelled', message: 'ended before it opened' },
		])
	})
})

describe('command lines through the Worker', () => {
	it('logs one ok line for a successful command', async () => {
		const lines = captureLogs()
		expect((await command('auth.status', {}, 'logs-ok')).status).toBe(200)
		expect(lines).toEqual([{ kind: 'command', name: 'auth.status', account: 'logs-ok', outcome: 'ok', durationMs: expect.any(Number) }])
	})

	it('logs one params line for a bad parameter, without the parameter', async () => {
		const lines = captureLogs()
		expect((await command('auth.start', { method: 'code', phone: 'secret-phone' }, 'logs-params')).status).toBe(400)
		expect(lines).toEqual([
			{ kind: 'command', name: 'auth.start', account: 'logs-params', outcome: 'error', durationMs: expect.any(Number), error: { code: 'params', message: 'phone must be 7 to 15 digits with the country code' } },
		])
		expect(JSON.stringify(lines)).not.toContain('secret-phone')
	})

	it('logs one forbidden line for a refused command', async () => {
		outboundCommand.current = defineCommand({ effect: 'outbound', params: v.object({}), run: async () => ({}) })
		const lines = captureLogs()
		const result = await runInDurableObject(env.ACCOUNT.getByName('logs-refused'), (account: Account) => account.execute('test.outbound' as never, {}))
		expect(result).toMatchObject({ ok: false, code: 'forbidden' })
		expect(lines).toEqual([expect.objectContaining({ kind: 'command', name: 'test.outbound', outcome: 'error', error: expect.objectContaining({ code: 'forbidden' }) })])
	})

	it('logs one conflict line for a session failure', async () => {
		await seedPaired('logs-session')
		const lines = captureLogs()
		expect((await command('auth.start', { method: 'qr' }, 'logs-session')).status).toBe(409)
		expect(lines).toEqual([
			{ kind: 'command', name: 'auth.start', account: 'logs-session', outcome: 'error', durationMs: expect.any(Number), error: { code: 'conflict', message: 'already paired; run auth.logout first' } },
		])
	})

	it('logs one internal line, with the real cause, for an unexpected throw', async () => {
		await seedAccount('logs-throw', (store, storage) => {
			store.saveState({ kind: 'paired', jid: JID, pairedAt: 1 })
			storage.sql.exec('INSERT INTO auth_creds (id, creds, updated_at) VALUES (1, ?, 0)', 'not json')
		})
		const lines = captureLogs()
		const res = await command('auth.status', { connect: true }, 'logs-throw')
		expect(await res.json()).toEqual({ error: 'internal error' })
		expect(lines).toEqual([expect.objectContaining({ kind: 'command', outcome: 'error', error: { code: 'internal', message: expect.stringContaining('JSON') } })])
		expect(lines.methods).toEqual(['error'])
	})

	it('times a command and its failed connection, and masks a JID in the failure', async () => {
		await seedPaired('logs-slow')
		const wa = new FakeWhatsApp()
		wa.fetchVersion = () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error(`down for ${JID}`)), 60))
		await useFake('logs-slow', wa)
		const lines = captureLogs()
		expect(await (await command('auth.status', { connect: true }, 'logs-slow')).json()).toMatchObject({ connected: false })
		expect(lines).toEqual([
			{ kind: 'connect', name: 'status', ending: 'failed', account: 'logs-slow', outcome: 'error', durationMs: expect.any(Number), error: { code: 'failed', message: 'could not fetch the WhatsApp Web version: down for <jid>' } },
			expect.objectContaining({ kind: 'command', name: 'auth.status', outcome: 'ok' }),
		])
		for (const line of lines) expect(line.durationMs).toBeGreaterThanOrEqual(50)
	})
})

describe('the account name', () => {
	it('is readable inside an object made with getByName', async () => {
		expect(await runInDurableObject(env.ACCOUNT.getByName('named-acct'), (_account, state) => state.id.name)).toBe('named-acct')
		const lines = captureLogs()
		await runInDurableObject(env.ACCOUNT.getByName('named-acct'), (account: Account) => account.execute('auth.status', {}))
		expect(lines[0]).toMatchObject({ account: 'named-acct' })
	})

	it('falls back to "unnamed" for an object made without a name', async () => {
		const lines = captureLogs()
		const stub = env.ACCOUNT.get(env.ACCOUNT.newUniqueId())
		await runInDurableObject(stub, (account: Account) => account.execute('auth.status', {}))
		expect(lines[0]).toMatchObject({ account: 'unnamed' })
	})
})

describe('handshake line', () => {
	it('logs an ok connect line named handshake when a pairing ref arrives', async () => {
		const wa = new FakeWhatsApp()
		await useFake('hs-ok', wa, (socket) => later(() => socket.offerQr('ref-1')))
		const lines = captureLogs()
		expect((await env.ACCOUNT.getByName('hs-ok').handshake()).ok).toBe(true)
		expect(lines).toEqual([{ kind: 'connect', name: 'handshake', ending: 'cancelled', account: 'hs-ok', outcome: 'ok', durationMs: expect.any(Number) }])
	})

	it('logs a failed line when the version cannot be fetched', async () => {
		const wa = new FakeWhatsApp()
		wa.fetchVersion = fail('sw.js unavailable')
		await useFake('hs-fail', wa)
		const lines = captureLogs()
		expect((await env.ACCOUNT.getByName('hs-fail').handshake()).ok).toBe(false)
		expect(lines).toEqual([expect.objectContaining({ name: 'handshake', ending: 'failed', outcome: 'error', error: { code: 'failed', message: 'sw.js unavailable' } })])
	})

	it('logs a cancelled line when no pairing ref comes in time', () =>
		runInDurableObject(env.ACCOUNT.getByName('hs-slow'), async (account: Account) => {
			vi.useFakeTimers()
			try {
				account.createSocket = new FakeWhatsApp().createSocket
				const lines = captureLogs()
				const probe = account.handshake()
				await flush()
				await vi.advanceTimersByTimeAsync(25_000)
				await probe
				expect(lines).toEqual([expect.objectContaining({ name: 'handshake', ending: 'cancelled', outcome: 'error', durationMs: 25_000, error: { code: 'cancelled', message: 'no pairing ref within 25000 ms' } })])
			} finally {
				vi.useRealTimers()
			}
		}))
})

describe('connect lines', () => {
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
			return body(new Session(auth, wa.createSocket, 'acct'), wa, captureLogs())
		})

	it('logs the time to open, and how the attempt ended, once it ends', () =>
		withSession(async (session, wa, lines) => {
			const status = session.status({ connect: true })
			await flush()
			await vi.advanceTimersByTimeAsync(40)
			wa.last.open()
			expect(await status).toMatchObject({ connected: true })
			expect(lines).toEqual([])
			await vi.advanceTimersByTimeAsync(SETTLE_MS)
			expect(lines).toEqual([{ kind: 'connect', name: 'status', ending: 'cancelled', account: 'acct', outcome: 'ok', durationMs: 40 }])
		}))

	it('logs an opened attempt that WhatsApp then closes', () =>
		withSession(async (session, wa, lines) => {
			const status = session.status({ connect: true })
			await flush()
			wa.last.open()
			await status
			wa.last.close(DisconnectReason.connectionClosed)
			await flush()
			expect(lines).toEqual([expect.objectContaining({ ending: 'closed', outcome: 'ok', durationMs: 0 })])
		}))

	it('logs a close before it opened as an error with a masked message', () =>
		withSession(async (session, wa, lines) => {
			const status = session.status({ connect: true })
			await flush()
			wa.last.close(DisconnectReason.connectionClosed, `stream errored for ${JID}`)
			await status
			expect(lines).toEqual([expect.objectContaining({ ending: 'closed', outcome: 'error', error: { code: 'closed', message: 'stream errored for <jid>' } })])
		}))

	it('logs a connect that times out as cancelled, with how long it waited', () =>
		withSession(async (session, _wa, lines) => {
			const status = session.status({ connect: true })
			await vi.advanceTimersByTimeAsync(CONNECT_WAIT_MS)
			expect(await status).toMatchObject({ connected: false })
			expect(lines).toEqual([expect.objectContaining({ ending: 'cancelled', outcome: 'error', durationMs: CONNECT_WAIT_MS, error: { code: 'cancelled', message: 'ended before it opened' } })])
		}))

	it('logs a socket that cannot be built as failed', () =>
		withSession(async (session, wa, lines) => {
			wa.fetchVersion = fail('sw.js unavailable')
			await session.status({ connect: true })
			expect(lines).toEqual([expect.objectContaining({ ending: 'failed', outcome: 'error', error: { code: 'failed', message: 'could not fetch the WhatsApp Web version: sw.js unavailable' } })])
		}))

	it('logs a cancel while the socket is still being built', () =>
		withSession(async (session, wa, lines) => {
			wa.fetchVersion = (signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))
			const started = session.start({ method: 'qr' }).catch(() => {})
			await flush()
			await session.logout({ force: false })
			await started
			await flush()
			expect(lines.filter((line) => line.kind === 'connect')).toEqual([expect.objectContaining({ name: 'pairing', ending: 'cancelled', outcome: 'error' })])
		}, false))

	it('logs the handover WhatsApp asks for after the phone accepts as ok, named for what opened it', () =>
		withSession(async (session, wa, lines) => {
			const started = session.start({ method: 'qr' })
			await flush()
			wa.last.offerQr('QR-1')
			await started
			wa.last.accept(JID)
			wa.last.close(DisconnectReason.restartRequired)
			await flush()
			expect(lines).toEqual([expect.objectContaining({ name: 'pairing', ending: 'restartRequired', outcome: 'ok' })])
		}, false))

	it('logs an unlink as loggedOut under the name logout', () =>
		withSession(async (session, wa, lines) => {
			const done = session.logout({ force: false })
			await flush()
			wa.last.open()
			await done
			expect(lines).toEqual([expect.objectContaining({ name: 'logout', ending: 'loggedOut', outcome: 'ok' })])
		}))
})

describe('what is never logged', () => {
	const QR = 'QR-SECRET-TEXT-1@abc'
	const SECRETS = ['test-token', QR, 'ABCD1234', '972501234567', '501234567', '123-45', '15550001111', 's.whatsapp.net']

	it('keeps the token, QR, pairing code, phone number, JID and parameters out of every line of a full pairing', async () => {
		const wa = new FakeWhatsApp()
		const account = 'leak-check'
		await useFake(account, wa, (socket) => later(() => (wa.sockets.length === 1 ? socket.offerQr(QR) : socket.open())))
		const lines = captureLogs()

		const started = await command('auth.start', { method: 'code', phone: '+972 (50) 123-45.67' }, account)
		expect(await started.json()).toEqual({ method: 'code', code: 'ABCD1234' })
		await runInDurableObject(env.ACCOUNT.getByName(account), () => {
			wa.last.accept(JID)
			wa.last.close(DisconnectReason.restartRequired)
		})
		await vi.waitFor(async () => expect(await (await command('auth.status', {}, account)).json()).toMatchObject({ state: { kind: 'paired' } }))

		expect(lines.map((line) => line.kind)).toContain('connect')
		expect(lines.filter((line) => line.kind === 'command').length).toBeGreaterThanOrEqual(2)
		const written = JSON.stringify(lines)
		for (const secret of SECRETS) expect(written, secret).not.toContain(secret)
	})
})
