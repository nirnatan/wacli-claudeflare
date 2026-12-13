import { env, exports } from 'cloudflare:workers'
import { abortAllDurableObjects, runInDurableObject } from 'cloudflare:test'
import { AuthStore } from '../src/wa/auth-store'

export const withStore = <T>(body: (store: AuthStore, storage: DurableObjectStorage) => T | Promise<T>) =>
	runInDurableObject(env.ACCOUNT.getByName(`store-${crypto.randomUUID()}`), (_instance, state) =>
		body(new AuthStore(state.storage), state.storage),
	)

interface ApiInit {
	method?: string
	body?: string
	token?: string | null // null sends no Authorization header
}

export const api = (path: string, { method = 'GET', body, token = 'test-token' }: ApiInit = {}) =>
	exports.default.fetch(
		new Request(`https://example.test${path}`, {
			method,
			body,
			headers: token === null ? {} : { Authorization: `Bearer ${token}` },
		}),
	)

/** Writes the account's stored rows, then restarts its object so the next request loads them. */
export async function seedAccount(name: string, seed: (store: AuthStore, storage: DurableObjectStorage) => void): Promise<void> {
	await runInDurableObject(env.ACCOUNT.getByName(name), (_instance, state) => seed(new AuthStore(state.storage), state.storage))
	await abortAllDurableObjects()
}
