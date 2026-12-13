import { env, exports } from 'cloudflare:workers'
import { abortAllDurableObjects, runInDurableObject } from 'cloudflare:test'
import type { Account } from '../src/gateway'
import { AuthStore } from '../src/wa/auth-store'
import type { FakeSocket, FakeWhatsApp } from './fake-whatsapp'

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

/** Replaces what the account's sockets do with the fake, and lets the test play WhatsApp from inside the object. */
export function useFake(account: string, wa: FakeWhatsApp, onSocket: (socket: FakeSocket) => void = () => {}): Promise<void> {
	return runInDurableObject(env.ACCOUNT.getByName(account), (instance: Account) => {
		instance.createSocket = async (auth, signal) => {
			const created = await wa.createSocket(auth, signal)
			if (created.ok) onSocket(wa.last)
			return created
		}
	})
}

export const later = (action: () => void) => setTimeout(action, 0) // the object's own timer: its I/O cannot be driven from the test's context
