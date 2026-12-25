import { describe, expect, it } from 'vitest'
import type { CommandContext } from '../src/commands/define'
import { commandNamed } from '../src/commands/registry'
import { AGENT_SCOPES } from '../src/scopes'
import type { SessionState } from '../src/wa/session-state'
import type { SyncStatus } from '../src/wa/sync'
import { INITIAL_SYNC_STATE, SyncStateStore } from '../src/wa/sync-state'
import { asAgent, JID, seedAccount } from './helpers'

const T = Date.UTC(2026, 11, 14, 9, 30)
const IDLE: SyncStatus = {
	lastSuccessAt: null,
	lastAttemptAt: null,
	lastOutcome: null,
	lastError: null,
	consecutiveFailures: 0,
	interruptedRuns: 0,
	running: null,
	nextSyncAt: null,
	newestMessageAt: null,
	intervalMinutes: 15,
	chosenIntervalMinutes: null,
	defaultIntervalMinutes: 15,
	quietHours: null,
	asleep: false,
	budget: { day: '2026-12-14', rows: 12, limit: 70_000, left: 69_988 },
	databaseSize: 4_096,
}
const OWNER_ACTION = "Nothing new arrives until the owner links this service to their WhatsApp again from the service's pages. Tell the owner; no tool can link it."

/** The command alone, against a session state and a sync status, as `Account.execute` hands them over. */
const statusOf = (state: SessionState, sync: Partial<SyncStatus> = {}) =>
	commandNamed('account.status').execute({ session: { state }, sync: { status: () => ({ ...IDLE, ...sync }) }, modes: { mode: 'read-only' }, scopes: new Set(AGENT_SCOPES) } as unknown as CommandContext, {})

describe('the account status an agent reads', () => {
	it('says a linked account is linked, when it last synced and ended, and when the next sync is due, every time in ISO', async () => {
		expect(await statusOf({ kind: 'paired', jid: JID, pairedAt: 1 }, { lastSuccessAt: T, lastAttemptAt: T, lastOutcome: 'ok', nextSyncAt: T + 900_000 })).toEqual({
			whatsapp: 'linked',
			sending: 'off',
			syncing: false,
			nextSyncAt: '2026-12-14T09:45:00.000Z',
			lastSync: { outcome: 'ok', endedAt: '2026-12-14T09:30:00.000Z' },
			syncedAt: '2026-12-14T09:30:00.000Z',
		})
	})

	it('gives a failed sync its code and the service\'s words, and leaves the end out while a sync runs', async () => {
		const failed = { lastAttemptAt: T, lastOutcome: 'failed', lastError: { code: 'upstream', message: 'could not connect' } } as const
		expect((await statusOf({ kind: 'paired', jid: JID, pairedAt: 1 }, failed)).lastSync).toEqual({ outcome: 'failed', endedAt: '2026-12-14T09:30:00.000Z', error: { code: 'upstream', message: 'could not connect' } })
		const running = await statusOf({ kind: 'paired', jid: JID, pairedAt: 1 }, { ...failed, running: { since: T, trigger: 'alarm' } })
		expect(running).toMatchObject({ syncing: true, lastSync: { outcome: 'failed', error: { code: 'upstream' } } })
		expect(running.lastSync).not.toHaveProperty('endedAt') // the attempt's time is this run's start
	})

	it('leaves the end out of an interrupted sync, whose recorded time is its start', async () => {
		const interrupted = { lastAttemptAt: T, lastOutcome: 'interrupted', lastError: { code: 'interrupted', message: 'the run was cut by a deploy or an eviction' } } as const
		expect((await statusOf({ kind: 'paired', jid: JID, pairedAt: 1 }, interrupted)).lastSync).toEqual({ outcome: 'interrupted', error: interrupted.lastError })
	})

	it.each([
		['not paired', { kind: 'unpaired' }, 'not_linked'],
		['being paired', { kind: 'pairing', method: 'qr', startedAt: 1 }, 'pairing'],
		['logged out by WhatsApp', { kind: 'revoked', reason: 'loggedOut', revokedAt: 1 }, 'logged_out'],
	] as const)('tells the agent what to tell the owner when the account is %s', async (_what, state, whatsapp) => {
		expect(await statusOf(state)).toEqual({ whatsapp, ownerAction: OWNER_ACTION, sending: 'off', syncing: false, nextSyncAt: null, lastSync: null, syncedAt: null })
	})

	it('carries nothing of the pages\' status: no pairing QR or code, no budget, no database size, no epoch milliseconds', async () => {
		const text = JSON.stringify(await statusOf({ kind: 'pairing', method: 'code', startedAt: T }, { lastSuccessAt: T, lastAttemptAt: T, lastOutcome: 'ok' }))
		expect(text).not.toMatch(/qr|code|budget|database|offer|[0-9]{10}/i)
	})
})

describe('GET /status', () => {
	it('answers a bearer with the agent\'s view, from what the account has stored', async () => {
		await seedAccount('status-rest', (store, sql) => {
			store.saveState({ kind: 'paired', jid: JID, pairedAt: 1 })
			new SyncStateStore(sql).save({ ...INITIAL_SYNC_STATE, lastAttemptAt: T, lastSuccessAt: T, lastOutcome: 'ok' })
		})
		const response = await asAgent('/v1/accounts/status-rest/status')
		expect(response.status).toBe(200)
		expect(await response.json()).toMatchObject({ whatsapp: 'linked', syncing: false, lastSync: { outcome: 'ok', endedAt: '2026-12-14T09:30:00.000Z' }, syncedAt: '2026-12-14T09:30:00.000Z' })
	})
})
