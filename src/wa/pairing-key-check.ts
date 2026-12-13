import { Buffer } from 'node:buffer'
import { derivePairingCodeKey } from 'baileys'
import { describeError } from './errors'
import { installPbkdf2Shim, MAX_RUNTIME_ITERATIONS } from './pbkdf2-shim'

/** `capped` and `ms` are absent when the check failed before it could learn them. */
export type PairingKeyCheck = { ok: true; capped: boolean; ms: number } | { ok: false; error: string; capped?: boolean; ms?: number }

const VECTOR = {
	code: 'ABCD1234',
	salt: Buffer.alloc(32, 7),
	key: '3c9fb561c662b502ca2b9133821b6312ee08f3f57ade2b5e4c15434344af0a36', // Node's uncapped pbkdf2Sync(code, salt, 131072, 32, 'sha256')
}

const CAP_REFUSAL = /iteration counts above \d+ are not supported/

/** Asks the runtime itself, past the shim, whether it still refuses PBKDF2 above the cap. Any other refusal throws. */
async function runtimeIsCapped(): Promise<boolean> {
	const runtime = Object.getPrototypeOf(crypto.subtle) as SubtleCrypto
	const key = await runtime.importKey.call(crypto.subtle, 'raw', new Uint8Array(8), 'PBKDF2', false, ['deriveBits'])
	const algorithm = { name: 'PBKDF2', salt: new Uint8Array(32), iterations: MAX_RUNTIME_ITERATIONS + 1, hash: 'SHA-256' }
	return runtime.deriveBits.call(crypto.subtle, algorithm, key, 256).then(
		() => false,
		(err: unknown) => {
			if (CAP_REFUSAL.test(describeError(err))) return true
			throw err
		},
	)
}

/** Derives a known answer through Baileys' own pairing-code key function, the step that runs over the cap in production. Never throws. */
export async function checkPairingKey(): Promise<PairingKeyCheck> {
	let capped: boolean | undefined
	try {
		installPbkdf2Shim()
		capped = await runtimeIsCapped()
		const startedAt = Date.now()
		const key = await derivePairingCodeKey(VECTOR.code, VECTOR.salt)
		const ms = Date.now() - startedAt
		return key.toString('hex') === VECTOR.key ? { ok: true, capped, ms } : { ok: false, capped, ms, error: 'derived key does not match the known answer' }
	} catch (err) {
		return { ok: false, error: describeError(err), ...(capped === undefined ? {} : { capped }) }
	}
}
