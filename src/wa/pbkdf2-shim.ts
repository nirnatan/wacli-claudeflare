// Cloudflare's edge refuses PBKDF2 above 100,000 iterations (open-source workerd has no cap). Baileys derives
// the pairing-code key with 131,072 through the `subtle` object it captured at load, so this file overrides
// that object's methods and computes larger counts as an HMAC chain, which no cap covers.

export const MAX_RUNTIME_ITERATIONS = 100_000
const INSTALLED = Symbol.for('wacli.pbkdf2-shim')

type Bytes = ArrayBuffer | ArrayBufferView
type Algorithm = string | SubtleCryptoDeriveKeyAlgorithm
type ShimmedSubtle = SubtleCrypto & { [INSTALLED]?: true }

const copy = (data: Bytes) =>
	ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice() : new Uint8Array(data).slice()

const nameOf = (algorithm: string | { name: string }) => (typeof algorithm === 'string' ? algorithm : algorithm.name).toUpperCase()

interface LargePbkdf2 {
	salt: Uint8Array
	hash: string | SubtleCryptoHashAlgorithm
	iterations: number
	bytes: number
}

/** A valid PBKDF2 request the runtime would refuse for its count; anything else is the runtime's to answer. */
function largePbkdf2(algorithm: Algorithm, length: number | null | undefined): LargePbkdf2 | undefined {
	if (typeof algorithm === 'string' || nameOf(algorithm) !== 'PBKDF2') return
	const { salt, hash, iterations = 0 } = algorithm
	if (iterations <= MAX_RUNTIME_ITERATIONS || !salt || !hash || !length || length % 8 !== 0) return
	return { salt: copy(salt), hash, iterations, bytes: length / 8 }
}

async function pbkdf2(subtle: SubtleCrypto, password: Uint8Array, { salt, hash, iterations, bytes }: LargePbkdf2): Promise<ArrayBuffer> {
	const key = await subtle.importKey('raw', password, { name: 'HMAC', hash }, false, ['sign'])
	const hmac = async (data: Uint8Array) => new Uint8Array(await subtle.sign('HMAC', key, data))
	const out = new Uint8Array(bytes)
	for (let block = 1, offset = 0; offset < bytes; block++) {
		const first = new Uint8Array(salt.length + 4)
		first.set(salt)
		new DataView(first.buffer).setUint32(salt.length, block) // RFC 8018: U1 = PRF(P, S || INT(i))
		let u = await hmac(first)
		const t = u.slice()
		for (let i = 1; i < iterations; i++) {
			u = await hmac(u)
			for (let j = 0; j < t.length; j++) t[j]! ^= u[j]!
		}
		out.set(t.subarray(0, bytes - offset), offset)
		offset += t.length
	}
	return out.buffer
}

export function installPbkdf2Shim(subtle: ShimmedSubtle = crypto.subtle): void {
	if (subtle[INSTALLED]) return
	subtle[INSTALLED] = true
	const runtime = Object.getPrototypeOf(subtle) as SubtleCrypto // looked up per call, so a later patch of the runtime still applies
	const passwords = new WeakMap<CryptoKey, Uint8Array>() // a PBKDF2 key is not extractable, so keep its bytes from the import

	subtle.importKey = async (format, keyData, algorithm, extractable, usages) => {
		const key = await runtime.importKey.call(subtle, format, keyData, algorithm, extractable, usages)
		if (format === 'raw' && nameOf(algorithm) === 'PBKDF2') passwords.set(key, copy(keyData as Bytes))
		return key
	}

	subtle.deriveBits = (algorithm, baseKey, length) => {
		const password = passwords.get(baseKey)
		const request = password && largePbkdf2(algorithm, length)
		return request ? pbkdf2(subtle, password, request) : runtime.deriveBits.call(subtle, algorithm, baseKey, length)
	}
}
