import { env, exports } from 'cloudflare:workers'
import { abortAllDurableObjects, runInDurableObject } from 'cloudflare:test'
import { initAuthCreds } from 'baileys'
import type { AuthenticationCreds } from 'baileys'
import { expect, vi } from 'vitest'
import gateway from '../src/gateway'
import type { Account } from '../src/gateway'
import { Sql } from '../src/db/sql'
import { realConsole } from '../src/log'
import { AuthStore } from '../src/wa/auth-store'
import { GroupFetchStore } from '../src/wa/group-fetch'
import type { SocketHooks } from '../src/wa/connection'
import type { FakeSocket, FakeWhatsApp } from './fake-whatsapp'

/** An auth store on a fresh account's counting `Sql`; the body gets that `Sql` too, so there is one counter, as in the account. */
export const withStore = <T>(body: (store: AuthStore, sql: Sql) => T | Promise<T>) =>
	runInDurableObject(env.ACCOUNT.getByName(`store-${crypto.randomUUID()}`), (_instance, state) => {
		const sql = new Sql(state.storage)
		return body(new AuthStore(sql), sql)
	})

interface ApiInit {
	method?: string
	body?: string
	token?: string | null // null sends no Authorization header
	env?: Env // serves the request from the gateway with this env instead of the test Worker's
}

export function api(path: string, { method = 'GET', body, token = 'test-token', env: apiEnv }: ApiInit = {}): Promise<Response> {
	const request = new Request<unknown, IncomingRequestCfProperties>(`https://example.test${path}`, {
		method,
		body: method === 'GET' || method === 'HEAD' ? body : (body ?? ''), // workerd hands the Worker an empty stream, never null, for a client's bodiless DELETE or POST
		headers: token === null ? {} : { Authorization: `Bearer ${token}` },
		redirect: 'manual', // the loopback follows a redirect otherwise, and the test would see the page behind it
	})
	return apiEnv ? gateway.fetch(request, apiEnv) : exports.default.fetch(request)
}

/** The one error shape of every API response. */
export const failure = (code: string, message: unknown = expect.any(String)) => ({ error: { code, message } })

export const JID = '15550001111:7@s.whatsapp.net'

/** For a session whose test does not look at what its sockets store. */
export const noHooks = (): SocketHooks => ({ open() {}, flag() {}, beforeEnd() {} })

export const linkedCreds = (jid = JID): AuthenticationCreds => ({ ...initAuthCreds(), me: { id: jid }, account: { details: new Uint8Array([1]) } })

/** Lets every pending promise callback run, without advancing timers. */
export const flush = async () => {
	for (let i = 0; i < 20; i++) await Promise.resolve()
}

/** Writes the account's stored rows, then restarts its object so the next request loads them. */
export async function seedAccount(name: string, seed: (store: AuthStore, sql: Sql) => void): Promise<void> {
	await runInDurableObject(env.ACCOUNT.getByName(name), (_instance, state) => {
		const sql = new Sql(state.storage)
		seed(new AuthStore(sql), sql)
	})
	await abortAllDurableObjects()
}

/** An attempt of the group query that WhatsApp answered. */
export const ANSWERED = { why: 'first', result: 'ok' } as const

/** A paired account that has asked for its groups a moment ago, so its first run asks nothing: `groupsAskedAt` is when, or null for an account that never asked. */
export const seedPaired = (name: string, jid = JID, pairedAt = 1, groupsAskedAt: number | null = Date.now()) =>
	seedAccount(name, (store, sql) => {
		store.saveCreds(linkedCreds(jid))
		store.saveState({ kind: 'paired', jid, pairedAt })
		if (groupsAskedAt !== null) new GroupFetchStore(sql).record(groupsAskedAt, ANSWERED)
	})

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

export type LoggedLine = Record<string, unknown> & { kind: string; outcome: string; durationMs: number }

/** Collects everything that reaches the runtime's console, which only src/log.ts writes to, and the method each line came through. The caller restores with vi.restoreAllMocks(). */
export function captureLogs(): LoggedLine[] & { methods: string[] } {
	const lines: LoggedLine[] = []
	const methods: string[] = []
	const grabber = (method: string) => (line: unknown) => {
		lines.push(line as LoggedLine)
		methods.push(method)
	}
	for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(realConsole, method).mockImplementation(grabber(method))
	return Object.defineProperty(lines, 'methods', { value: methods }) as LoggedLine[] & { methods: string[] } // not enumerable, so toEqual compares the lines alone
}
