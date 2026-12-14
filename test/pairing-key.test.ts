import { Buffer } from 'node:buffer'
import { derivePairingCodeKey, initAuthCreds, makeWASocket } from 'baileys'
import type { SignalKeyStore } from 'baileys'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { installPbkdf2Shim, MAX_RUNTIME_ITERATIONS, MAX_SHIM_ITERATIONS } from '../src/wa/pbkdf2-shim'
import { endSocket } from '../src/wa/socket-options'
import { silentLogger } from './silent-logger'

// The test Worker carries Cloudflare's PBKDF2 cap through test/production-limits.ts.
// Expected keys come from Node, outside workerd:
// node -e "console.log(require('crypto').pbkdf2Sync(code, salt, 131072, 32, 'sha256').toString('hex'))"
const vectors = [
	{
		code: 'ABCD1234',
		salt: Buffer.alloc(32, 7),
		key: '3c9fb561c662b502ca2b9133821b6312ee08f3f57ade2b5e4c15434344af0a36',
	},
	{
		code: 'K7QZ2M9P',
		salt: Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex'),
		key: '4b1af4fbd8e8b96b0e8f737eb67c9c855310f6d78d7e01549799d172e318be4c',
	},
]
const [first] = vectors as [(typeof vectors)[0]]
const BAILEYS_ITERATIONS = 131_072

const runtime = Object.getPrototypeOf(crypto.subtle) as SubtleCrypto
const encode = (text: string) => new TextEncoder().encode(text)
const hex = (bits: ArrayBuffer) => Buffer.from(bits).toString('hex')
const importPbkdf2 = (keyData: BufferSource = encode(first.code)) => crypto.subtle.importKey('raw', keyData, 'PBKDF2', false, ['deriveBits'])
const detachedPassword = () => {
	const password = encode(first.code).buffer as ArrayBuffer
	structuredClone(password, { transfer: [password] })
	return password
}
const baileysAlgorithm = (overrides: object = {}) => ({ name: 'PBKDF2', salt: first.salt, iterations: BAILEYS_ITERATIONS, hash: 'SHA-256', ...overrides })

beforeAll(() => {
	installPbkdf2Shim()
})

afterEach(() => {
	vi.restoreAllMocks()
})

describe("Baileys' pairing-code key under Cloudflare's PBKDF2 cap", () => {
	it('is refused by the runtime, as in production', async () => {
		const key = await runtime.importKey.call(crypto.subtle, 'raw', encode(first.code), 'PBKDF2', false, ['deriveBits'])
		const refused = runtime.deriveBits.call(crypto.subtle, baileysAlgorithm(), key, 256)
		await expect(refused).rejects.toThrow('Pbkdf2 failed: iteration counts above 100000 are not supported (requested 131072).')
	})

	it.each(vectors)('derives the key for $code', async ({ code, salt, key }) => {
		const derived = await derivePairingCodeKey(code, salt)
		expect(derived.toString('hex')).toBe(key)
	})

	it('lets requestPairingCode build its request', async () => {
		const keys: SignalKeyStore = { get: async () => ({}), set: async () => {} }
		const socket = makeWASocket({ auth: { creds: initAuthCreds(), keys }, logger: silentLogger, waWebSocketUrl: 'ws://127.0.0.1:1' }) // a closed local port: nothing leaves the machine
		try {
			await expect(socket.requestPairingCode('0000000')).rejects.toThrow('Connection Closed') // the key is derived before the send that fails
		} finally {
			endSocket(socket)
		}
	})
})

describe('the PBKDF2 shim', () => {
	it.each([
		{ case: 'the hash as an object', algorithm: baileysAlgorithm({ hash: { name: 'sha-256' } }) },
		{ case: 'names in lower case', algorithm: baileysAlgorithm({ name: 'pbkdf2', hash: 'sha-256' }) },
		{ case: 'the salt as an ArrayBuffer', algorithm: baileysAlgorithm({ salt: first.salt.buffer.slice(first.salt.byteOffset, first.salt.byteOffset + 32) }) },
	])('computes the request Baileys makes, with $case', async ({ algorithm }) => {
		const viaRuntime = vi.spyOn(runtime, 'deriveBits')
		expect(hex(await crypto.subtle.deriveBits(algorithm, await importPbkdf2(), 256))).toBe(first.key)
		expect(viaRuntime).not.toHaveBeenCalled()
	})

	it('keeps the password as it was when the key was imported', async () => {
		const password = encode(first.code)
		const imported = importPbkdf2(password)
		password.fill(0)
		expect(hex(await crypto.subtle.deriveBits(baileysAlgorithm(), await imported, 256))).toBe(first.key)
	})

	it('keeps the salt as it was when the bits were requested', async () => {
		const salt = Uint8Array.from(first.salt)
		const derived = crypto.subtle.deriveBits(baileysAlgorithm({ salt }), await importPbkdf2(), 256)
		salt.fill(0)
		expect(hex(await derived)).toBe(first.key)
	})

	it('imports a detached buffer as the runtime does', async () => {
		const password = detachedPassword()
		const viaShim = await crypto.subtle.importKey('raw', password, 'PBKDF2', false, ['deriveBits'])
		const viaRuntime = await runtime.importKey.call(crypto.subtle, 'raw', password, 'PBKDF2', false, ['deriveBits'])
		expect(viaShim.algorithm).toEqual(viaRuntime.algorithm)
	})

	const answer = new ArrayBuffer(32)
	const other = async () => runtime.importKey.call(crypto.subtle, 'raw', encode(first.code), 'PBKDF2', false, ['deriveBits'])
	const detached = () => importPbkdf2(detachedPassword())
	it.each([
		{ case: 'a count at the cap', algorithm: baileysAlgorithm({ iterations: MAX_RUNTIME_ITERATIONS }) },
		{ case: 'a count below the cap', algorithm: baileysAlgorithm({ iterations: 1000 }) },
		{ case: 'a count above the ceiling', algorithm: baileysAlgorithm({ iterations: MAX_SHIM_ITERATIONS + 1 }) },
		{ case: 'a count that is not an integer', algorithm: baileysAlgorithm({ iterations: BAILEYS_ITERATIONS + 0.5 }) },
		{ case: 'a NaN count', algorithm: baileysAlgorithm({ iterations: Number.NaN }) },
		{ case: 'an infinite count', algorithm: baileysAlgorithm({ iterations: Number.POSITIVE_INFINITY }) },
		{ case: 'a count as a string', algorithm: baileysAlgorithm({ iterations: String(BAILEYS_ITERATIONS) }) },
		{ case: 'no count', algorithm: baileysAlgorithm({ iterations: undefined }) },
		{ case: 'another hash', algorithm: baileysAlgorithm({ hash: 'SHA-1' }) },
		{ case: 'another hash as an object', algorithm: baileysAlgorithm({ hash: { name: 'SHA-512' } }) },
		{ case: 'no hash', algorithm: baileysAlgorithm({ hash: undefined }) },
		{ case: 'a hash spelled with a long s', algorithm: baileysAlgorithm({ hash: 'ſha-256' }) },
		{ case: 'another length', algorithm: baileysAlgorithm(), bits: 512 },
		{ case: 'no length', algorithm: baileysAlgorithm(), bits: null },
		{ case: 'a string salt', algorithm: baileysAlgorithm({ salt: 'salt' }) },
		{ case: 'an empty salt', algorithm: baileysAlgorithm({ salt: new Uint8Array(0) }) },
		{ case: 'another algorithm', algorithm: baileysAlgorithm({ name: 'HKDF', info: new Uint8Array(0) }) },
		{ case: 'an algorithm named by a string', algorithm: 'PBKDF2' },
		{ case: 'a nameless algorithm', algorithm: { salt: first.salt, iterations: BAILEYS_ITERATIONS, hash: 'SHA-256' } },
		{ case: 'a null algorithm', algorithm: null },
		{ case: 'a key it did not import', algorithm: baileysAlgorithm(), key: other },
		{ case: 'a key imported from a detached buffer', algorithm: baileysAlgorithm(), key: detached },
		{ case: 'a null key', algorithm: baileysAlgorithm(), key: async () => null },
	])('passes $case to the runtime, unchanged', async ({ algorithm, bits = 256, key = importPbkdf2 }) => {
		const baseKey = (await key()) as CryptoKey
		const viaRuntime = vi.spyOn(runtime, 'deriveBits').mockResolvedValue(answer)
		const sign = vi.spyOn(runtime, 'sign')
		const pending = crypto.subtle.deriveBits(algorithm as never, baseKey, bits)
		expect(await pending).toBe(answer)
		expect(viaRuntime.mock.calls).toEqual([[algorithm, baseKey, bits]])
		expect(viaRuntime.mock.calls[0]?.[0]).toBe(algorithm)
		expect(sign).not.toHaveBeenCalled()
	})

	it("returns the runtime's refusal as a rejection, never a throw", async () => {
		let refused: Promise<ArrayBuffer> | undefined
		expect(() => (refused = crypto.subtle.deriveBits(null as never, null as never, 256))).not.toThrow()
		await expect(refused).rejects.toThrow('Cannot initialize DeriveKeyAlgorithm')
	})

	it('leaves other key imports to the runtime', async () => {
		const hkdf = await crypto.subtle.importKey('raw', encode(first.code), 'HKDF', false, ['deriveBits'])
		const jwk = await crypto.subtle.importKey('jwk', { kty: 'oct', k: 'QUJDRDEyMzQ' }, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
		expect([hkdf.algorithm, jwk.algorithm]).toEqual([{ name: 'HKDF' }, { name: 'HMAC', hash: { name: 'SHA-256' }, length: 64 }])
	})

	it('installs once', () => {
		const own = () => ['deriveBits', 'importKey'].map((name) => Object.getOwnPropertyDescriptor(crypto.subtle, name)?.value as unknown)
		const before = own()
		installPbkdf2Shim()
		expect(own()).toEqual(before)
		expect(before.every((method) => typeof method === 'function')).toBe(true)
	})

	it.each([
		{ case: 'a frozen object', subtle: () => Object.freeze(Object.create(runtime) as SubtleCrypto) },
		{
			case: 'an object that ignores the assignment',
			subtle: () => Object.create(runtime, { deriveBits: { get: () => undefined, set: () => {} } }) as SubtleCrypto,
		},
	])('fails loudly on $case', ({ subtle }) => {
		expect(() => installPbkdf2Shim(subtle())).toThrow('installPbkdf2Shim: crypto.subtle did not accept the override')
	})
})
