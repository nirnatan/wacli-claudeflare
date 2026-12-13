import { Buffer } from 'node:buffer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkPairingKey } from '../src/wa/pairing-key-check'

const { derivePairingCodeKey } = vi.hoisted(() => ({ derivePairingCodeKey: vi.fn() }))

vi.mock('baileys', async (importOriginal) => {
	const original = await importOriginal<typeof import('baileys')>()
	derivePairingCodeKey.mockImplementation(original.derivePairingCodeKey)
	return { ...original, derivePairingCodeKey }
})

const { installPbkdf2Shim } = vi.hoisted(() => ({ installPbkdf2Shim: vi.fn() }))

vi.mock('../src/wa/pbkdf2-shim', async (importOriginal) => {
	const original = await importOriginal<typeof import('../src/wa/pbkdf2-shim')>()
	installPbkdf2Shim.mockImplementation(original.installPbkdf2Shim)
	return { ...original, installPbkdf2Shim }
})

const runtime = Object.getPrototypeOf(crypto.subtle) as SubtleCrypto

afterEach(() => {
	vi.restoreAllMocks()
})

describe('checkPairingKey', () => {
	it("derives the known answer through Baileys' function and reports the runtime's cap", async () => {
		expect(await checkPairingKey()).toEqual({ ok: true, ms: expect.any(Number), capped: true })
		expect(derivePairingCodeKey).toHaveBeenCalledWith('ABCD1234', Buffer.alloc(32, 7))
	})

	it('reports an uncapped runtime, which no longer needs the shim', async () => {
		vi.spyOn(runtime, 'deriveBits').mockResolvedValueOnce(new ArrayBuffer(32))
		expect(await checkPairingKey()).toMatchObject({ ok: true, capped: false })
	})

	it('fails when the derived key differs from the known answer', async () => {
		derivePairingCodeKey.mockResolvedValueOnce(Buffer.alloc(32))
		expect(await checkPairingKey()).toEqual({ ok: false, ms: expect.any(Number), capped: true, error: 'derived key does not match the known answer' })
	})

	it("fails with the derivation's own message when it throws, and leaves redaction to the log", async () => {
		derivePairingCodeKey.mockRejectedValueOnce(new Error('refused code ABCD1234'))
		expect(await checkPairingKey()).toEqual({ ok: false, capped: true, error: 'refused code ABCD1234' })
	})

	it('fails without capped or ms when the shim does not install', async () => {
		installPbkdf2Shim.mockImplementationOnce(() => {
			throw new Error('installPbkdf2Shim: crypto.subtle did not accept the override')
		})
		derivePairingCodeKey.mockClear()
		expect(await checkPairingKey()).toEqual({ ok: false, error: 'installPbkdf2Shim: crypto.subtle did not accept the override' })
		expect(derivePairingCodeKey).not.toHaveBeenCalled()
	})

	it('fails without capped or ms when the runtime refuses the key import', async () => {
		vi.spyOn(runtime, 'importKey').mockRejectedValueOnce(new DOMException('PBKDF2 is not supported', 'NotSupportedError'))
		expect(await checkPairingKey()).toEqual({ ok: false, error: 'PBKDF2 is not supported' })
	})

	it('fails, rather than reporting the cap, when the runtime refuses for another reason', async () => {
		vi.spyOn(runtime, 'deriveBits').mockRejectedValueOnce(new DOMException('Out of memory', 'OperationError'))
		expect(await checkPairingKey()).toEqual({ ok: false, error: 'Out of memory' })
	})
})
