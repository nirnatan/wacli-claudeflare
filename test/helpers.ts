import { env, exports } from 'cloudflare:workers'
import { abortAllDurableObjects, runInDurableObject } from 'cloudflare:test'
import { initAuthCreds } from 'baileys'
import type { AuthenticationCreds } from 'baileys'
import { expect, vi } from 'vitest'
import gateway from '../src/gateway'
import type { Account } from '../src/gateway'
import { Sql } from '../src/db/sql'
import { runCommand } from '../src/commands/run'
import type { CommandName } from '../src/commands/registry'
import { errorResponse } from '../src/http'
import { generatedKey } from '../src/api-key'
import { bearerCaller } from '../src/auth'
import { AGENT_SCOPES, PAGES_CALLER } from '../src/scopes'
import type { Caller } from '../src/scopes'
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
	body?: string | Uint8Array<ArrayBuffer> // bytes for a body that is not text
	token?: string | null // null sends no Authorization header
	env?: Env // serves the request from the gateway with this env instead of the test Worker's
	headers?: Record<string, string>
}

export function api(path: string, { method = 'GET', body, token = 'test-token', env: apiEnv, headers = {} }: ApiInit = {}): Promise<Response> {
	const request = new Request<unknown, IncomingRequestCfProperties>(`https://example.test${path}`, {
		method,
		body: method === 'GET' || method === 'HEAD' ? body : (body ?? ''), // workerd hands the Worker an empty stream, never null, for a client's bodiless DELETE or POST
		headers: token === null ? headers : { Authorization: `Bearer ${token}`, ...headers },
		redirect: 'manual', // the loopback follows a redirect otherwise, and the test would see the page behind it
	})
	return apiEnv ? gateway.fetch(request, apiEnv) : exports.default.fetch(request)
}

/** A made-up key for the agent, long enough to be accepted; a test never holds a real one. */
export const AGENT_TEST_TOKEN = 'agent-key-of-the-tests-0123456789-abcdefghij'

export const withEnv = (extra: Record<string, unknown>): Env => ({ ...env, ...extra })

/** The deploy once AGENT_TOKEN is set: the agent's own key is the bearer. */
export const SPLIT_ENV = withEnv({ AGENT_TOKEN: AGENT_TEST_TOKEN })

export const API = 'test-token' // the tests' own API_TOKEN, from vitest.config.ts
export const SHORT = 'agent-key-too-short'

/** The other two auth modes: AGENT_TOKEN unset, equal to API_TOKEN, and shorter than 32 characters. */
export const SHARED = withEnv({ AGENT_TOKEN: undefined })
export const SAME = withEnv({ AGENT_TOKEN: API })
export const TOO_SHORT = withEnv({ AGENT_TOKEN: SHORT })

/** The one way to call the API as the agent: its own key, in the deploy that has one. */
export const asAgent = (path: string, init: Omit<ApiInit, 'token' | 'env'> = {}): Promise<Response> => api(path, { ...init, token: AGENT_TEST_TOKEN, env: SPLIT_ENV })

/** A command as the pages run it, with every scope, answered the way the API would. For pairing, cancelling and logging out, which no REST route reaches. */
export async function asPages(account: string, name: CommandName, params: unknown = {}): Promise<Response> {
	const result = await runCommand(env, account, name, params, PAGES_CALLER)
	return result.ok ? Response.json(result.value) : errorResponse(result.code, result.error, result.retryAfterSeconds)
}

/** The agent's own credential, as the gateway hands it to an account. */
export const AGENT_CALLER: Caller = { scopes: AGENT_SCOPES, keyId: null }

/** What the gateway would grant a bearer, for the tests that pin the grant. */
export const scopesOf = async (deploy: Env, bearer: string) => (await bearerCaller(deploy, bearer)).scopes
export const keyScopes = async (deploy: Env, bearer: string) => (await generatedKey(deploy, bearer)).scopes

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
