// Cloudflare's edge refuses PBKDF2 above 100,000 iterations; the open-source workerd these tests run in does not.
// Setup file: puts the edge's check into the runtime's own SubtleCrypto and into `node:crypto`, the four entry points
// workerd's source checks, so tests see what production sees. The message is the one production logged on 2026-12-13.
import { vi } from 'vitest'

const CAP = 100_000
const PATCHED = Symbol.for('wacli.production-pbkdf2-cap')

const refusal = (iterations: number) => `Pbkdf2 failed: iteration counts above ${CAP} are not supported (requested ${iterations}).`

const pbkdf2Iterations = (algorithm: unknown): number => {
	if (typeof algorithm !== 'object' || algorithm === null) return 0
	const { name, iterations } = algorithm as { name?: unknown; iterations?: unknown }
	return typeof name === 'string' && name.toUpperCase() === 'PBKDF2' && typeof iterations === 'number' ? iterations : 0
}

const runtime = Object.getPrototypeOf(crypto.subtle) as SubtleCrypto & { [PATCHED]?: true }

if (!runtime[PATCHED]) {
	runtime[PATCHED] = true
	const own = <K extends 'deriveBits' | 'deriveKey'>(name: K) => Object.getOwnPropertyDescriptor(runtime, name)?.value as SubtleCrypto[K]
	const capped =
		<K extends 'deriveBits' | 'deriveKey'>(original: SubtleCrypto[K]) =>
		function (this: SubtleCrypto, ...args: Parameters<SubtleCrypto[K]>) {
			const iterations = pbkdf2Iterations(args[0])
			if (iterations > CAP) return Promise.reject(new DOMException(refusal(iterations), 'NotSupportedError')) // production logged only the message, so the type is a guess
			return (original as (...a: unknown[]) => unknown).apply(this, args)
		} as SubtleCrypto[K]
	runtime.deriveBits = capped<'deriveBits'>(own('deriveBits'))
	runtime.deriveKey = capped<'deriveKey'>(own('deriveKey'))
}

vi.mock('node:crypto', async (importOriginal) => {
	const original = await importOriginal<typeof import('node:crypto')>()
	const pbkdf2Sync: typeof original.pbkdf2Sync = (password, salt, iterations, keylen, digest) => {
		if (iterations > CAP) throw new Error(refusal(iterations))
		return original.pbkdf2Sync(password, salt, iterations, keylen, digest)
	}
	const pbkdf2: typeof original.pbkdf2 = (password, salt, iterations, keylen, digest, callback) => {
		if (iterations > CAP) queueMicrotask(() => callback(new Error(refusal(iterations)), Buffer.alloc(0)))
		else original.pbkdf2(password, salt, iterations, keylen, digest, callback)
	}
	return { ...original, pbkdf2, pbkdf2Sync, default: { ...original, pbkdf2, pbkdf2Sync } }
})
