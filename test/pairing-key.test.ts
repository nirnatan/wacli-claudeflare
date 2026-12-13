import { Buffer } from 'node:buffer'
import { pbkdf2Sync } from 'node:crypto'
import { derivePairingCodeKey, initAuthCreds, makeWASocket } from 'baileys'
import type { SignalKeyStore } from 'baileys'
import { describe, expect, it } from 'vitest'
import { installPbkdf2Shim, MAX_RUNTIME_ITERATIONS } from '../src/wa/pbkdf2-shim'
import { endSocket } from '../src/wa/socket-options' // loading it installs the shim, as in production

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

const runtime = Object.getPrototypeOf(crypto.subtle) as SubtleCrypto
const encode = (text: string) => new TextEncoder().encode(text)

type Outcome = { hex: string } | { error: string }

const settle = (pending: Promise<ArrayBuffer>): Promise<Outcome> =>
	pending.then(
		(bits) => ({ hex: Buffer.from(bits).toString('hex') }),
		(error: Error) => ({ error: `${error.name}: ${error.message}` }),
	)

const pbkdf2Key = () => crypto.subtle.importKey('raw', encode('ABCD1234').buffer as ArrayBuffer, 'PBKDF2', false, ['deriveBits']) // Baileys passes a view

describe("Baileys' pairing-code key under Cloudflare's PBKDF2 cap", () => {
	it('is refused by the runtime, as in production', async () => {
		const key = await runtime.importKey.call(crypto.subtle, 'raw', encode('ABCD1234'), 'PBKDF2', false, ['deriveBits'])
		const refused = runtime.deriveBits.call(crypto.subtle, { name: 'PBKDF2', salt: new Uint8Array(32), iterations: 131_072, hash: 'SHA-256' }, key, 256)
		await expect(refused).rejects.toThrow('Pbkdf2 failed: iteration counts above 100000 are not supported (requested 131072).')
	})

	it.each(vectors)('derives the key for $code', async ({ code, salt, key }) => {
		const derived = await derivePairingCodeKey(code, salt)
		expect(derived.toString('hex')).toBe(key)
	})

	it('lets requestPairingCode build its request', async () => {
		const keys: SignalKeyStore = { get: async () => ({}), set: async () => {} }
		const noop = () => {}
		const logger = { level: 'silent', child: () => logger, trace: noop, debug: noop, info: noop, warn: noop, error: noop }
		const socket = makeWASocket({ auth: { creds: initAuthCreds(), keys }, logger, waWebSocketUrl: 'ws://127.0.0.1:1' }) // a closed local port: nothing leaves the machine
		try {
			await expect(socket.requestPairingCode('0000000')).rejects.toThrow('Connection Closed') // the key is derived before the send that fails
		} finally {
			endSocket(socket)
		}
	})
})

describe('the PBKDF2 shim', () => {
	it.each([
		{ hash: 'SHA-256', bits: 256 },
		{ hash: 'SHA-1', bits: 160 },
		{ hash: 'SHA-512', bits: 512 },
		{ hash: 'SHA-256', bits: 1024 + 64 }, // more than one block, and a partial last block
	])('matches PBKDF2 for $hash and $bits bits above the cap', async ({ hash, bits }) => {
		const salt = new Uint8Array(16).fill(3)
		const iterations = MAX_RUNTIME_ITERATIONS + 1
		const derived = await crypto.subtle.deriveBits({ name: 'pbkdf2', salt, iterations, hash: { name: hash } }, await pbkdf2Key(), bits)
		const node = pbkdf2Sync('ABCD1234', salt, iterations, bits / 8, hash.replace('-', '').toLowerCase()) // uncapped in open-source workerd
		expect(Buffer.from(derived).toString('hex')).toBe(node.toString('hex'))
	})

	const salt = new Uint8Array(32).fill(7)
	const over = MAX_RUNTIME_ITERATIONS + 1
	it.each([
		{ case: 'PBKDF2 at the cap', algorithm: { name: 'PBKDF2', salt, iterations: MAX_RUNTIME_ITERATIONS, hash: 'SHA-256' }, bits: 256 },
		{ case: 'PBKDF2 below the cap', algorithm: { name: 'PBKDF2', salt, iterations: 1000, hash: 'SHA-256' }, bits: 256 },
		{ case: 'no iteration count', algorithm: { name: 'PBKDF2', salt, hash: 'SHA-256' }, bits: 256 },
		{ case: 'no salt', algorithm: { name: 'PBKDF2', iterations: over, hash: 'SHA-256' }, bits: 256 },
		{ case: 'no hash', algorithm: { name: 'PBKDF2', salt, iterations: over }, bits: 256 },
		{ case: 'no length', algorithm: { name: 'PBKDF2', salt, iterations: over, hash: 'SHA-256' }, bits: null },
		{ case: 'a length in bits that is not whole bytes', algorithm: { name: 'PBKDF2', salt, iterations: over, hash: 'SHA-256' }, bits: 255 },
		{ case: 'another algorithm', algorithm: { name: 'HKDF', salt, iterations: over, hash: 'SHA-256', info: salt }, bits: 256 },
		{ case: 'an algorithm named by a string', algorithm: 'PBKDF2', bits: 256 },
	])('leaves $case to the runtime', async ({ algorithm, bits }) => {
		const key = await pbkdf2Key()
		const viaShim = await settle(crypto.subtle.deriveBits(algorithm, key, bits))
		expect(viaShim).toEqual(await settle(runtime.deriveBits.call(crypto.subtle, algorithm, key, bits)))
	})

	it('leaves a key it did not import to the runtime', async () => {
		const key = await runtime.importKey.call(crypto.subtle, 'raw', encode('ABCD1234'), 'PBKDF2', false, ['deriveBits'])
		const derived = settle(crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: over, hash: 'SHA-256' }, key, 256))
		expect(await derived).toEqual({ error: `NotSupportedError: Pbkdf2 failed: iteration counts above 100000 are not supported (requested ${over}).` })
	})

	it('leaves other key imports to the runtime', async () => {
		const hkdf = await crypto.subtle.importKey('raw', encode('ABCD1234').buffer as ArrayBuffer, 'HKDF', false, ['deriveBits'])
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
})
