import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { ProtocolAddress, SessionCipher, SessionRecord } from 'libsignal'
import type { SignalStorage } from 'libsignal'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installConsoleGuard, realConsole } from '../src/log'
import { captureLogs, JID } from './helpers'

afterEach(() => {
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

const sources = import.meta.glob<string>(['../src/**/*.ts', '!../src/gen/**'], { eager: true, query: '?raw', import: 'default' })
const gatewaySource = sources['../src/gateway.ts'] ?? ''
const logSource = sources['../src/log.ts'] ?? ''
const valueImports = (text: string) => text.match(/^import\s(?!type\b).*$/gm) ?? []
const KEY = 'q83vEjRWeJq8ze8SNFZ4mrzN7xI0VniavM3vEjRWeJo=' // made up
const METHODS = ['log', 'info', 'debug', 'trace', 'warn', 'error', 'table', 'aFutureMethod'] as const

/** A console of mocks with the guard installed, so a test sees both what the guard wrote and whether any raw call got through. */
function guardedFake() {
	const raw = Object.fromEntries(METHODS.map((name) => [name, vi.fn()]))
	const fake: Record<(typeof METHODS)[number], (...args: unknown[]) => void> = Object.assign(Object.create(null) as object, raw) as never
	installConsoleGuard(fake as unknown as Console)
	const rawCalls = () => Object.values(raw).flatMap((mock) => mock.mock.calls)
	return { fake, rawCalls }
}

const dependency = (method: 'warn' | 'error', message: string) => ({ kind: 'dependency', method, outcome: 'error', error: { code: 'console', message } })

describe('the console guard', () => {
	it('re-writes a warning or an error as one dependency line at warn level, and lets no raw call through', () => {
		const lines = captureLogs()
		const { fake, rawCalls } = guardedFake()
		fake.warn('Closing open session in favor of incoming prekey bundle')
		fake.error('Session error:Error: Bad MAC', 'Error: Bad MAC\n    at decrypt (bundle.js:1:1)')
		expect(lines).toEqual([dependency('warn', 'Closing open session in favor of incoming prekey bundle'), dependency('error', 'Session error:Error: Bad MAC')])
		expect(lines.methods).toEqual(['warn', 'warn'])
		expect(rawCalls()).toEqual([])
	})

	it('masks a JID and a base64 run in the message', () => {
		const lines = captureLogs()
		guardedFake().fake.warn(`no session for ${JID}, base key ${KEY}`)
		expect(lines).toEqual([dependency('warn', 'no session for <jid>, base key <secret>')])
	})

	it('never serializes an object, an error or its stack', () => {
		const lines = captureLogs()
		const { fake } = guardedFake()
		fake.warn('Closing session:', { indexInfo: { baseKey: KEY } })
		fake.error(new Error(`decrypt failed for ${JID}`))
		fake.error({ baseKey: KEY })
		expect(lines).toEqual([dependency('warn', 'Closing session:'), dependency('error', '<object>'), dependency('error', '<object>')])
		expect(JSON.stringify(lines)).not.toMatch(/baseKey|decrypt failed|at /)
	})

	it.each(METHODS.filter((name) => name !== 'warn' && name !== 'error'))('drops console.%s', (name) => {
		const lines = captureLogs()
		const { fake, rawCalls } = guardedFake()
		fake[name]('Closing session:', { indexInfo: { baseKey: KEY } })
		expect(lines).toEqual([])
		expect(rawCalls()).toEqual([])
	})

	it('replaces the methods of the console\'s class, but not its constructor or what every object inherits', () => {
		class FakeConsole {
			log() {}
			warn() {}
			error() {}
		}
		const fake = new FakeConsole()
		const lines = captureLogs()
		installConsoleGuard(fake as unknown as Console)
		fake.warn()
		expect(lines).toEqual([dependency('warn', '<undefined>')])
		expect([fake.constructor, Reflect.get(fake, 'hasOwnProperty')]).toEqual([FakeConsole, Reflect.get(Object.prototype, 'hasOwnProperty')])
	})

	it('guards the runtime console when the gateway loads, before any dependency', () => {
		const lines = captureLogs()
		console.warn(`left ${JID}`)
		console.error('Failed to decrypt message with any known session...')
		expect(lines).toEqual([dependency('warn', 'left <jid>'), dependency('error', 'Failed to decrypt message with any known session...')])
		expect(gatewaySource.match(/^import .*$/m)?.[0]).toMatch(/ from '\.\/log'/) // the entry imports the logger first, so the guard installs before anything else evaluates
	})

	it('imports nothing but types into src/log.ts, so nothing evaluates before the guard installs', () => {
		expect(valueImports(logSource)).toEqual([])
	})

	it.each(["import { Boom } from '@hapi/boom'", "import debug from 'debug'", "import './wa/connection'", "import type { A } from './a'\nimport { b } from './b'"])('finds the value import in %s', (text) => {
		expect(valueImports(text)).not.toEqual([])
	})

	it('throws at install, naming the method, when one cannot be replaced', () => {
		const fake = { log() {}, warn() {}, error() {} }
		Object.defineProperty(fake, 'warn', { value: () => {}, writable: false })
		expect(() => installConsoleGuard(fake as unknown as Console)).toThrow('installConsoleGuard: console.warn did not accept the guard')
	})

	it('throws at install on a frozen console', () => {
		const fake = Object.freeze({ log() {}, warn() {}, error() {} })
		expect(() => installConsoleGuard(fake as unknown as Console)).toThrow(/installConsoleGuard: console\.\w+ did not accept the guard/)
	})

	it('throws at install, naming the marker, when the console takes no new property', () => {
		const fake = Object.preventExtensions({ log() {}, warn() {}, error() {} })
		expect(() => installConsoleGuard(fake as unknown as Console)).toThrow('installConsoleGuard: console.(the install marker) did not accept the guard')
	})

	it('guards the console inside the Account object', async () => {
		const lines = captureLogs()
		await runInDurableObject(env.ACCOUNT.getByName('console-guard'), () => {
			console.warn('Session already open')
			console.info('Opening session:', { indexInfo: { baseKey: KEY } })
		})
		expect(lines).toEqual([dependency('warn', 'Session already open')])
	})

	it('is installed once: a second install changes nothing and returns the same real methods', () => {
		const lines = captureLogs()
		const { fake } = guardedFake()
		const { warn, info } = fake
		const real = installConsoleGuard(fake as unknown as Console)
		expect([installConsoleGuard(fake as unknown as Console), fake.warn, fake.info]).toEqual([real, warn, info])
		expect(installConsoleGuard()).toBe(realConsole)
		fake.warn('once')
		expect(lines).toEqual([dependency('warn', 'once')])
	})
})

describe('the Signal library under the guard', () => {
	const BASE_KEY = Buffer.alloc(33, 5) // made up

	function guardedGlobal() {
		const { fake, rawCalls } = guardedFake()
		vi.stubGlobal('console', fake)
		return rawCalls
	}

	it('drops the session entry it prints when it closes a session, and keeps its warning', () => {
		const lines = captureLogs()
		const rawCalls = guardedGlobal()
		const record = new SessionRecord() as unknown as { closeSession(session: unknown): void }
		const session = { indexInfo: { baseKey: BASE_KEY, closed: -1 } }
		record.closeSession(session) // console.info("Closing session:", session)
		record.closeSession(session) // console.warn("Session already closed", session)
		vi.unstubAllGlobals()
		expect(rawCalls()).toEqual([])
		expect(lines).toEqual([dependency('warn', 'Session already closed')])
		expect(JSON.stringify(lines)).not.toContain(BASE_KEY.toString('base64'))
	})

	it('reports a message it cannot decrypt as warn lines, without the stack', async () => {
		const lines = captureLogs()
		const record = new SessionRecord() as unknown as { setSession(session: unknown): void }
		record.setSession({ indexInfo: { baseKey: BASE_KEY, closed: -1 } })
		const storage = { loadSession: () => Promise.resolve(record) } as unknown as SignalStorage
		const cipher = new SessionCipher(storage, new ProtocolAddress('made-up', 1))
		const rawCalls = guardedGlobal()
		const decrypted = cipher.decryptWhisperMessage(Buffer.from([0x22, 1, 2, 3, 4, 5, 6, 7, 8, 9])) // version 2, which it refuses
		await expect(decrypted).rejects.toThrow('No matching sessions found for message')
		vi.unstubAllGlobals()
		expect(rawCalls()).toEqual([])
		expect(lines).toEqual([
			dependency('error', 'Failed to decrypt message with any known session...'),
			dependency('error', 'Session error:Error: Incompatible version number on WhisperMessage'),
		])
		expect(lines.methods).toEqual(['warn', 'warn'])
	})
})

// Lint's no-console covers a direct console call. This covers the way around the guard: the real methods it keeps for log.
const BYPASS = /\brealConsole\b|\binstallConsoleGuard\b|wacli\.console-guard/

describe('src/', () => {
	it('writes to the real console only through log in src/log.ts', () => {
		const offenders = Object.entries(sources)
			.filter(([path, text]) => path !== '../src/log.ts' && BYPASS.test(text))
			.map(([path]) => path)
		expect(offenders, 'write a line with log() from src/log.ts').toEqual([])
	})

	it.each(["import { realConsole } from './log'", 'installConsoleGuard()', "Symbol.for('wacli.console-guard')"])('finds %s', (line) => {
		expect(BYPASS.test(line)).toBe(true)
	})
})
