import { Buffer } from 'node:buffer'
import { derivePairingCodeKey } from 'baileys'
import { redact } from '../log'
import { describeError } from './errors'
import { installPbkdf2Shim, MAX_RUNTIME_ITERATIONS } from './pbkdf2-shim'

export type PairingKeyCheck = { capped: boolean; ms: number } & ({ ok: true } | { ok: false; error: string })

const VECTOR = {
	code: 'ABCD1234',
	salt: Buffer.alloc(32, 7),
	key: '3c9fb561c662b502ca2b9133821b6312ee08f3f57ade2b5e4c15434344af0a36', // Node's uncapped pbkdf2Sync(code, salt, 131072, 32, 'sha256')
}

/** Asks the runtime itself, past the shim, whether it still refuses PBKDF2 above the cap. */
async function runtimeIsCapped(): Promise<boolean> {
	const runtime = Object.getPrototypeOf(crypto.subtle) as SubtleCrypto
	const key = await runtime.importKey.call(crypto.subtle, 'raw', new Uint8Array(8), 'PBKDF2', false, ['deriveBits'])
	const algorithm = { name: 'PBKDF2', salt: new Uint8Array(32), iterations: MAX_RUNTIME_ITERATIONS + 1, hash: 'SHA-256' }
	return runtime.deriveBits.call(crypto.subtle, algorithm, key, 256).then(
		() => false,
		() => true,
	)
}

/** Derives a known answer through Baileys' own pairing-code key function, the step that runs over the cap in production. */
export async function checkPairingKey(): Promise<PairingKeyCheck> {
	installPbkdf2Shim()
	const capped = await runtimeIsCapped()
	const startedAt = Date.now()
	const error = await derivePairingCodeKey(VECTOR.code, VECTOR.salt).then(
		(key) => (key.toString('hex') === VECTOR.key ? undefined : 'derived key does not match the known answer'),
		(err: unknown) => redact(describeError(err)),
	)
	const ms = Date.now() - startedAt
	return error === undefined ? { ok: true, ms, capped } : { ok: false, ms, capped, error }
}
