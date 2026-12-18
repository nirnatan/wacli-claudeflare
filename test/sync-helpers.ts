import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { vi } from 'vitest'
import { Account } from '../src/gateway'
import { Sql } from '../src/db/sql'
import { findChat } from '../src/store/chats'
import { getMessageByKey } from '../src/store/messages'
import { SyncStateStore } from '../src/wa/sync-state'
import type { SyncRan, SyncReport } from '../src/wa/sync'
import { SYNC_TIMING } from '../src/wa/sync-run'
import { ANN } from './fixtures/events'
import { FakeWhatsApp } from './fake-whatsapp'
import { flush, seedAccount, seedPaired } from './helpers'

const realSetTimeout = globalThis.setTimeout // captured before any test installs fake timers

/** Waits for real I/O (storage, the alarm API), which fake timers do not drive. */
export const io = (ms = 5): Promise<void> => new Promise((resolve) => realSetTimeout(resolve, ms))

export interface Harness {
	account: Account
	wa: FakeWhatsApp
	sql: Sql // a counting wrapper of its own over the account's storage, for reading what the run stored
	storage: DurableObjectStorage
	state: () => ReturnType<SyncStateStore['load']>
}

/** A paired account object (restarted, so it loads its stored state) with a fake WhatsApp, and the vars of its env overridden. `sending` stores the owner's switch as on. */
export async function inAccount<T>(name: string, body: (h: Harness) => Promise<T>, { vars = {}, paired = true, sending = false, seed, groupsAskedAt }: { vars?: Record<string, string>; paired?: boolean; sending?: boolean; seed?: (sql: Sql) => void; groupsAskedAt?: number | null } = {}): Promise<T> {
	vi.useRealTimers() // seeding and the object's startup are real I/O; fake timers are on again once the object is up
	if (paired) await seedPaired(name, undefined, undefined, groupsAskedAt)
	if (seed || sending) {
		await seedAccount(name, (_store, sql) => {
			if (sending) sql.run("INSERT OR REPLACE INTO service_mode (id, mode, changed_at) VALUES (1, 'read-send', 1)") // the owner's switch, as the pages leave it
			seed?.(sql)
		})
	}
	return runInDurableObject(env.ACCOUNT.getByName(name), async (_instance, state) => {
		const account = new Account(state, { ...env, ...vars })
		const wa = new FakeWhatsApp()
		account.createSocket = wa.createSocket
		await account.ready
		vi.useFakeTimers()
		const sql = new Sql(state.storage)
		return body({ account, wa, sql, storage: state.storage, state: () => new SyncStateStore(sql).load() })
	})
}

/** Starts a sync and lets the socket be built. The run itself is in `run`: awaiting it waits for the whole sync. */
export async function startRun(h: Harness, trigger: 'alarm' | 'command' = 'command') {
	const run = h.account.sync.run(trigger)
	await flush()
	return { run }
}

/** The socket opens and WhatsApp starts holding its queue for the device, as it does for a paired one. */
export async function openQueue(h: Harness): Promise<void> {
	h.wa.last.open()
	h.wa.last.startQueue()
	await flush()
}

export const stored = (sql: Sql, id: string, chat = ANN) => {
	const found = findChat(sql, [chat])
	return found ? getMessageByKey(sql, found.row.id, id) : null
}

/** The result of a run that was made: a failure or a held call fails the test. */
export function ran(report: SyncReport): SyncRan {
	if (!report.ok || report.result.outcome === 'held') throw new Error(`no run was made: ${JSON.stringify(report)}`)
	return report.result
}

export const settle = (ms: number) => vi.advanceTimersByTimeAsync(ms)

/** Lets the command cooldown pass, so the next command runs instead of answering with the last run (`SYNC_TIMING.commandCooldownMs`). */
export const pastCooldown = () => settle(SYNC_TIMING.commandCooldownMs)
