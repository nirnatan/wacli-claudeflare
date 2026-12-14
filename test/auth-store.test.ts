import { addTransactionCapability, initAuthCreds, proto } from 'baileys'
import { LIDMappingStore } from 'baileys/lib/Signal/lid-mapping.js'
import { describe, expect, it } from 'vitest'
import { AuthStore, storedOtherForm } from '../src/wa/auth-store'
import { silentLogger } from './silent-logger'
import type { SessionState } from '../src/wa/session-state'
import { withStore } from './helpers'

const bytes = (...values: number[]) => Buffer.from(values) // revived values are Buffers, as in Baileys' own file store

describe('creds', () => {
	it('is empty until saved', () => withStore((store) => expect(store.loadCreds()).toBeNull()))

	it('round-trips including binary fields', () =>
		withStore((store) => {
			const creds = initAuthCreds()
			store.saveCreds(creds)
			const loaded = store.loadCreds()
			expect(loaded).toEqual(creds)
			expect(loaded?.noiseKey.private).toBeInstanceOf(Uint8Array)
			expect(Buffer.from(loaded?.advSecretKey ?? '', 'base64').length).toBeGreaterThan(0)
		}))

	it('keeps one row across saves', () =>
		withStore((store, sql) => {
			store.saveCreds(initAuthCreds())
			const second = initAuthCreds()
			store.saveCreds(second)
			expect(sql.all('SELECT COUNT(*) AS n FROM auth_creds')).toEqual([{ n: 1 }])
			expect(store.loadCreds()).toEqual(second)
		}))
})

describe('signal keys', () => {
	it('sets, gets and deletes by null', () =>
		withStore(async (store) => {
			await store.keys.set({ session: { a: bytes(1, 2, 3), b: bytes(4) }, 'sender-key-memory': { g: { 'x@s.whatsapp.net': true } } })
			expect(await store.keys.get('session', ['a', 'b', 'missing'])).toEqual({ a: bytes(1, 2, 3), b: bytes(4) })
			expect(await store.keys.get('sender-key-memory', ['g'])).toEqual({ g: { 'x@s.whatsapp.net': true } })

			await store.keys.set({ session: { a: null } })
			expect(await store.keys.get('session', ['a', 'b'])).toEqual({ b: bytes(4) })
		}))

	it('ignores a type whose entries are undefined', () =>
		withStore(async (store) => {
			await store.keys.set({ session: undefined, 'identity-key': { x: bytes(2) } })
			expect(await store.keys.get('session', ['x'])).toEqual({})
			expect(await store.keys.get('identity-key', ['x'])).toEqual({ x: bytes(2) })
		}))

	it('keeps the same id under different types apart', () =>
		withStore(async (store) => {
			await store.keys.set({ session: { x: bytes(1) }, 'identity-key': { x: bytes(2) } })
			expect(await store.keys.get('session', ['x'])).toEqual({ x: bytes(1) })
			expect(await store.keys.get('identity-key', ['x'])).toEqual({ x: bytes(2) })
		}))

	it('returns app-state-sync-key values as usable protobuf messages', () =>
		withStore(async (store) => {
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
		withStore(async (store) => {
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
		withStore(async (store) => {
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
		withStore((store) => {
			expect(store.loadState()).toEqual({ kind: 'unpaired' })
			store.saveState({ kind: 'revoked', reason: 'removed', revokedAt: 5 })
			expect(store.loadState()).toEqual({ kind: 'revoked', reason: 'removed', revokedAt: 5 })
		}))

	it('reset() deletes creds and keys and records the next state', () =>
		withStore(async (store, sql) => {
			store.saveCreds(initAuthCreds())
			await store.keys.set({ session: { a: bytes(1) } })
			store.saveState({ kind: 'paired', jid: 'j@s.whatsapp.net', pairedAt: 1 })
			store.reset({ kind: 'unpaired' }, 'unlink_confirmed')
			expect(store.loadCreds()).toBeNull()
			expect(await store.keys.get('session', ['a'])).toEqual({})
			expect(store.loadState()).toEqual({ kind: 'unpaired' })
			for (const table of ['auth_creds', 'signal_keys']) {
				expect(sql.all(`SELECT COUNT(*) AS n FROM ${table}`)).toEqual([{ n: 0 }])
			}
		}))

	it('reset() changes nothing when writing the next state fails', () =>
		withStore(async (store) => {
			const creds = initAuthCreds()
			store.saveCreds(creds)
			await store.keys.set({ session: { a: bytes(1) } })
			const unencodable = { kind: 'revoked', reason: 'x', revokedAt: 1n } as unknown as SessionState // BigInt cannot be serialised
			expect(() => store.reset(unencodable, 'forced')).toThrow('BigInt')
			expect(store.loadCreds()).toEqual(creds)
			expect(await store.keys.get('session', ['a'])).toEqual({ a: bytes(1) })
		}))

	it('reset() refuses to delete linked creds for a device it calls not linked', () =>
		withStore(async (store) => {
			const creds = { ...initAuthCreds(), me: { id: 'j@s.whatsapp.net' }, account: { details: bytes(1) } }
			store.saveCreds(creds)
			await store.keys.set({ session: { a: bytes(1) } })
			expect(() => store.reset({ kind: 'unpaired' }, 'not_linked')).toThrow('refusing to delete the creds of a linked device')
			expect(store.loadCreds()?.account).toBeDefined()
			expect(await store.keys.get('session', ['a'])).toEqual({ a: bytes(1) })
		}))

	it('reset() deletes creds the phone never accepted', () =>
		withStore((store) => {
			store.saveCreds(initAuthCreds())
			store.reset({ kind: 'unpaired' }, 'not_linked')
			expect(store.loadCreds()).toBeNull()
		}))

	it('survives constructing a second store over the same storage', () =>
		withStore(async (first, sql) => {
			const creds = initAuthCreds()
			first.saveCreds(creds)
			await first.keys.set({ session: { a: bytes(7) } })
			first.saveState({ kind: 'paired', jid: 'j@s.whatsapp.net', pairedAt: 1 })
			const second = new AuthStore(sql)
			expect(second.loadCreds()).toEqual(creds)
			expect(await second.keys.get('session', ['a'])).toEqual({ a: bytes(7) })
			expect(second.loadState()).toEqual({ kind: 'paired', jid: 'j@s.whatsapp.net', pairedAt: 1 })
		}))
})

describe('counted rows', () => {
	it('counts what the store writes on the account\'s Sql', () =>
		withStore(async (store, sql) => {
			const written = () => sql.counts.written
			let mark = written()
			store.saveCreds(initAuthCreds())
			expect(written() - mark).toBe(1)
			mark = written()
			await store.keys.set({ session: { a: bytes(1), b: bytes(2), c: bytes(3) } })
			expect(written() - mark).toBe(3) // a WITHOUT ROWID table has no separate index row
			mark = written()
			store.saveState({ kind: 'unpaired' })
			expect(written() - mark).toBe(1)
			mark = written()
			store.reset({ kind: 'unpaired' }, 'forced')
			expect(written() - mark).toBe(5) // one creds row, three keys and the state row: deletes count too
			expect(sql.counts.read).toBeGreaterThan(0)
		}))
})

describe('storedOtherForm', () => {
	const PN = '15550001111@s.whatsapp.net'
	const LID = '24680135792468@lid'

	it('reads both forms of a mapping that Baileys\' own LIDMappingStore wrote through this store, as Baileys reads it, in one row each', () =>
		withStore(async (store, sql) => {
			const mappings = new LIDMappingStore(addTransactionCapability(store.keys, silentLogger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 }), silentLogger)
			await mappings.storeLIDPNMappings([{ lid: '24680135792468:3@lid', pn: '15550001111:3@s.whatsapp.net' }])
			expect(sql.all("SELECT id, value FROM signal_keys WHERE type = 'lid-mapping' ORDER BY id")).toEqual([
				{ id: '15550001111', value: '"24680135792468"' },
				{ id: '24680135792468_reverse', value: '"15550001111"' },
			]) // the layout this reader depends on
			expect(await mappings.getPNForLID(LID)).toBe('15550001111:0@s.whatsapp.net')
			const before = sql.counts.read
			expect([storedOtherForm(sql, LID), storedOtherForm(sql, `${LID.split('@')[0]}:7@lid`), storedOtherForm(sql, PN)]).toEqual([PN, PN, LID])
			expect(sql.counts.read - before).toBe(3)
		}))

	it('is null for an unknown JID, a group, a JID that does not parse, and a value that is not a user', () =>
		withStore(async (store, sql) => {
			await store.keys.set({ 'lid-mapping': { '15550002222': 7 as never, '97531246809753_reverse': '' } })
			expect(['15550009999@s.whatsapp.net', '120363000000000001@g.us', 'not a jid', '15550002222@s.whatsapp.net', '97531246809753@lid'].map((jid) => storedOtherForm(sql, jid))).toEqual([null, null, null, null, null])
		}))

	it('is null for a stored value that does not parse: a row that is not a mapping is no mapping', () =>
		withStore((_store, sql) => {
			sql.run("INSERT INTO signal_keys (type, id, value) VALUES ('lid-mapping', '15550003333', '{not json'), ('lid-mapping', '97531246803333_reverse', '')")
			expect([storedOtherForm(sql, '15550003333@s.whatsapp.net'), storedOtherForm(sql, '97531246803333@lid')]).toEqual([null, null])
		}))
})
