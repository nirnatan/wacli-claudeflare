import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { initAuthCreds, proto } from 'baileys'
import { describe, expect, it } from 'vitest'
import { AuthStore } from '../src/wa/auth-store'
import type { SessionState } from '../src/wa/session-state'

const withStore = <T>(name: string, body: (store: AuthStore, storage: DurableObjectStorage) => T | Promise<T>) =>
	runInDurableObject(env.ACCOUNT.getByName(name), (_instance, state) => body(new AuthStore(state.storage), state.storage))

const bytes = (...values: number[]) => Buffer.from(values) // revived values are Buffers, as in Baileys' own file store

describe('creds', () => {
	it('is empty until saved', () => withStore('creds-empty', (store) => expect(store.loadCreds()).toBeNull()))

	it('round-trips including binary fields', () =>
		withStore('creds-roundtrip', (store) => {
			const creds = initAuthCreds()
			store.saveCreds(creds)
			const loaded = store.loadCreds()
			expect(loaded).toEqual(creds)
			expect(loaded?.noiseKey.private).toBeInstanceOf(Uint8Array)
			expect(Buffer.from(loaded?.advSecretKey ?? '', 'base64').length).toBeGreaterThan(0)
		}))

	it('keeps one row across saves', () =>
		withStore('creds-overwrite', (store, storage) => {
			store.saveCreds(initAuthCreds())
			const second = initAuthCreds()
			store.saveCreds(second)
			expect(storage.sql.exec('SELECT COUNT(*) AS n FROM auth_creds').one().n).toBe(1)
			expect(store.loadCreds()).toEqual(second)
		}))
})

describe('signal keys', () => {
	it('sets, gets and deletes by null', () =>
		withStore('keys-basic', async (store) => {
			await store.keys.set({ session: { a: bytes(1, 2, 3), b: bytes(4) }, 'sender-key-memory': { g: { 'x@s.whatsapp.net': true } } })
			expect(await store.keys.get('session', ['a', 'b', 'missing'])).toEqual({ a: bytes(1, 2, 3), b: bytes(4) })
			expect(await store.keys.get('sender-key-memory', ['g'])).toEqual({ g: { 'x@s.whatsapp.net': true } })

			await store.keys.set({ session: { a: null } })
			expect(await store.keys.get('session', ['a', 'b'])).toEqual({ b: bytes(4) })
		}))

	it('keeps the same id under different types apart', () =>
		withStore('keys-types', async (store) => {
			await store.keys.set({ session: { x: bytes(1) }, 'identity-key': { x: bytes(2) } })
			expect(await store.keys.get('session', ['x'])).toEqual({ x: bytes(1) })
			expect(await store.keys.get('identity-key', ['x'])).toEqual({ x: bytes(2) })
		}))

	it('returns app-state-sync-key values as usable protobuf messages', () =>
		withStore('keys-appstate', async (store) => {
			const keyData = bytes(9, 8, 7)
			await store.keys.set({
				'app-state-sync-key': { k1: proto.Message.AppStateSyncKeyData.fromObject({ keyData, timestamp: 42 }) },
			})
			const { k1 } = await store.keys.get('app-state-sync-key', ['k1'])
			expect(k1).toBeInstanceOf(proto.Message.AppStateSyncKeyData)
			expect(Array.from(k1?.keyData ?? [])).toEqual([9, 8, 7])
			expect(Number(k1?.timestamp)).toBe(42)
			expect(proto.Message.AppStateSyncKeyData.encode(k1 as proto.Message.AppStateSyncKeyData).finish().length).toBeGreaterThan(0)
		}))

	it('applies nothing when a later write in the same call fails', () =>
		withStore('keys-atomic', async (store) => {
			await store.keys.set({ session: { existing: bytes(1) } })
			const poison = { toJSON: () => { throw new Error('unserialisable') } }
			await expect(
				Promise.resolve().then(() =>
					store.keys.set({ session: { first: bytes(2), existing: null }, 'pre-key': { second: poison as never } }),
				),
			).rejects.toThrow('unserialisable')
			expect(await store.keys.get('session', ['first', 'existing'])).toEqual({ existing: bytes(1) })
		}))

	it('gets more than 100 ids in one call', () =>
		withStore('keys-many', async (store) => {
			const written = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`id${i}`, bytes(i)]))
			await store.keys.set({ session: written })
			const ids = [...Object.keys(written), 'absent1', 'absent2']
			const found = await store.keys.get('session', ids)
			expect(Object.keys(found)).toHaveLength(150)
			expect(found.id149).toEqual(bytes(149))
		}))
})

describe('state and clear', () => {
	it('defaults to unpaired and saves state', () =>
		withStore('state-basic', (store) => {
			expect(store.loadState()).toEqual({ kind: 'unpaired' })
			store.saveState({ kind: 'revoked', reason: 'removed', revokedAt: 5 })
			expect(store.loadState()).toEqual({ kind: 'revoked', reason: 'removed', revokedAt: 5 })
		}))

	it('reset() deletes creds and keys and records the next state', () =>
		withStore('reset-all', async (store, storage) => {
			store.saveCreds(initAuthCreds())
			await store.keys.set({ session: { a: bytes(1) } })
			store.saveState({ kind: 'paired', jid: 'j@s.whatsapp.net', pairedAt: 1 })
			store.reset({ kind: 'unpaired' }, 'unlink_confirmed')
			expect(store.loadCreds()).toBeNull()
			expect(await store.keys.get('session', ['a'])).toEqual({})
			expect(store.loadState()).toEqual({ kind: 'unpaired' })
			for (const table of ['auth_creds', 'signal_keys']) {
				expect(storage.sql.exec(`SELECT COUNT(*) AS n FROM ${table}`).one().n).toBe(0)
			}
		}))

	it('reset() changes nothing when writing the next state fails', () =>
		withStore('reset-atomic', async (store) => {
			const creds = initAuthCreds()
			store.saveCreds(creds)
			await store.keys.set({ session: { a: bytes(1) } })
			const unencodable = { kind: 'revoked', reason: 'x', revokedAt: 1n } as unknown as SessionState // BigInt cannot be serialised
			expect(() => store.reset(unencodable, 'forced')).toThrow()
			expect(store.loadCreds()).toEqual(creds)
			expect(await store.keys.get('session', ['a'])).toEqual({ a: bytes(1) })
		}))

	it('reset() refuses to delete linked creds for a device it calls not linked', () =>
		withStore('reset-linked', async (store) => {
			const creds = { ...initAuthCreds(), me: { id: 'j@s.whatsapp.net' }, account: { details: bytes(1) } }
			store.saveCreds(creds)
			await store.keys.set({ session: { a: bytes(1) } })
			expect(() => store.reset({ kind: 'unpaired' }, 'not_linked')).toThrow()
			expect(store.loadCreds()?.account).toBeDefined()
			expect(await store.keys.get('session', ['a'])).toEqual({ a: bytes(1) })
		}))

	it('reset() deletes creds the phone never accepted', () =>
		withStore('reset-unlinked', (store) => {
			store.saveCreds(initAuthCreds())
			store.reset({ kind: 'unpaired' }, 'not_linked')
			expect(store.loadCreds()).toBeNull()
		}))

	it('survives constructing a second store over the same storage', () =>
		withStore('state-second', async (first, storage) => {
			const creds = initAuthCreds()
			first.saveCreds(creds)
			await first.keys.set({ session: { a: bytes(7) } })
			first.saveState({ kind: 'paired', jid: 'j@s.whatsapp.net', pairedAt: 1 })
			const second = new AuthStore(storage)
			expect(second.loadCreds()).toEqual(creds)
			expect(await second.keys.get('session', ['a'])).toEqual({ a: bytes(7) })
			expect(second.loadState()).toEqual({ kind: 'paired', jid: 'j@s.whatsapp.net', pairedAt: 1 })
		}))
})
