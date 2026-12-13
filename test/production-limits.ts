// Cloudflare's edge refuses PBKDF2 above 100,000 iterations; the open-source workerd these tests run in does not.
// Setup file: puts the edge's check into the runtime's own SubtleCrypto, so tests see what production sees.
// The message is the one production logged on 2026-12-13.
const CAP = 100_000
const PATCHED = Symbol.for('wacli.production-pbkdf2-cap')

const runtime = Object.getPrototypeOf(crypto.subtle) as SubtleCrypto & { [PATCHED]?: true }

if (!runtime[PATCHED]) {
	runtime[PATCHED] = true
	const deriveBits = Object.getOwnPropertyDescriptor(runtime, 'deriveBits')?.value as SubtleCrypto['deriveBits']
	runtime.deriveBits = function (this: SubtleCrypto, algorithm, baseKey, length) {
		const iterations = typeof algorithm === 'string' || algorithm.name.toUpperCase() !== 'PBKDF2' ? 0 : (algorithm.iterations ?? 0)
		if (iterations > CAP) {
			return Promise.reject(
				new DOMException(`Pbkdf2 failed: iteration counts above ${CAP} are not supported (requested ${iterations}).`, 'NotSupportedError'),
			)
		}
		return deriveBits.call(this, algorithm, baseKey, length)
	}
}
