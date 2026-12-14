// Cloudflare's edge refuses PBKDF2 above 100,000 iterations. Baileys' pairing-code key needs 131,072 through the
// `subtle` object it captured at load, so this computes that one request as an HMAC chain, which no cap covers.

export const MAX_RUNTIME_ITERATIONS = 100_000
export const MAX_SHIM_ITERATIONS = 1_000_000 // 5 to 7.5 s of CPU on the edge: room for WhatsApp to raise the count, a bound on a mistaken caller
const KEY_BITS = 256
const INSTALLED = Symbol.for('wacli.pbkdf2-shim')

type ShimmedSubtle = SubtleCrypto & { [INSTALLED]?: true }

interface Pbkdf2Request {
	password: Uint8Array
	salt: Uint8Array
	iterations: number
}

const nameOf = (value: unknown): string | undefined => {
	const name = typeof value === 'object' && value !== null ? (value as { name?: unknown }).name : value
	return typeof name === 'string' ? name.replace(/[a-z]+/g, (letters) => letters.toUpperCase()) : undefined // ASCII only, as Web Crypto folds names
}

/** A copy of a non-empty `BufferSource`. A detached buffer reads as empty. */
function bytesOf(data: unknown): Uint8Array | undefined {
	if (ArrayBuffer.isView(data) && data.byteLength > 0) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice()
	if (data instanceof ArrayBuffer && data.byteLength > 0) return new Uint8Array(data).slice()
	return undefined
}

/** RFC 8018 PBKDF2-HMAC-SHA256 for one 32-byte block, the whole of Baileys' key. */
async function pbkdf2Sha256(subtle: SubtleCrypto, { password, salt, iterations }: Pbkdf2Request): Promise<ArrayBuffer> {
	const key = await subtle.importKey('raw', password, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
	const first = new Uint8Array(salt.length + 4)
	first.set(salt)
	first[first.length - 1] = 1 // U1 = PRF(P, S || INT(1))
	let u = new Uint8Array(await subtle.sign('HMAC', key, first))
	const t = u.slice()
	for (let i = 1; i < iterations; i++) {
		u = new Uint8Array(await subtle.sign('HMAC', key, u))
		for (let j = 0; j < t.length; j++) t[j]! ^= u[j]!
	}
	return t.buffer
}

export function installPbkdf2Shim(subtle: ShimmedSubtle = crypto.subtle): void {
	if (subtle[INSTALLED]) return
	const runtime = Object.getPrototypeOf(subtle) as SubtleCrypto // looked up per call, so a later patch of the runtime still applies
	const passwords = new WeakMap<CryptoKey, Uint8Array>() // a PBKDF2 key is not extractable, so keep its bytes from the import

	const recognise = (algorithm: unknown, baseKey: CryptoKey, length: number | null | undefined): Pbkdf2Request | undefined => {
		if (length !== KEY_BITS || nameOf(algorithm) !== 'PBKDF2') return undefined
		const { salt, hash, iterations = 0 } = algorithm as SubtleCryptoDeriveKeyAlgorithm
		if (!Number.isInteger(iterations) || iterations <= MAX_RUNTIME_ITERATIONS || iterations > MAX_SHIM_ITERATIONS) return undefined
		const password = passwords.get(baseKey)
		const saltBytes = bytesOf(salt)
		return nameOf(hash) === 'SHA-256' && password && saltBytes ? { password, salt: saltBytes, iterations } : undefined
	}

	const importKey: SubtleCrypto['importKey'] = async (format, keyData, algorithm, extractable, usages) => {
		const password = format === 'raw' && nameOf(algorithm) === 'PBKDF2' ? bytesOf(keyData) : undefined // copied now, as the runtime does
		const key = await runtime.importKey.call(subtle, format, keyData, algorithm, extractable, usages)
		if (password) passwords.set(key, password)
		return key
	}

	const deriveBits: SubtleCrypto['deriveBits'] = async (algorithm, baseKey, length) => {
		const request = recognise(algorithm, baseKey, length)
		return request ? pbkdf2Sha256(subtle, request) : runtime.deriveBits.call(subtle, algorithm, baseKey, length)
	}

	const installed = Reflect.set(subtle, 'importKey', importKey) && Reflect.set(subtle, 'deriveBits', deriveBits)
	if (!installed || subtle.importKey !== importKey || subtle.deriveBits !== deriveBits) {
		throw new Error('installPbkdf2Shim: crypto.subtle did not accept the override, so pairing by code would fail on the edge')
	}
	subtle[INSTALLED] = true
}
