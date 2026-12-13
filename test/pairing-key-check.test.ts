import { Buffer } from 'node:buffer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkPairingKey } from '../src/wa/pairing-key-check'

const { derivePairingCodeKey } = vi.hoisted(() => ({ derivePairingCodeKey: vi.fn() }))

vi.mock('baileys', async (importOriginal) => {
	const original = await importOriginal<typeof import('baileys')>()
	derivePairingCodeKey.mockImplementation(original.derivePairingCodeKey)
	return { ...original, derivePairingCodeKey }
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

	it('fails with a redacted message when the derivation throws', async () => {
		derivePairingCodeKey.mockRejectedValueOnce(new Error('refused code ABCD1234 for 972 50 123 4567'))
		expect(await checkPairingKey()).toMatchObject({ ok: false, error: 'refused code <code> for <digits>' })
	})
})
