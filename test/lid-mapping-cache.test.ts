import { addTransactionCapability, initAuthCreds } from 'baileys'
import { makeLibSignalRepository } from 'baileys/lib/Signal/libsignal.js'
import { describe, expect, it } from 'vitest'
import { makeSignalRepository } from '../src/wa/socket-options'
import { withStore } from './helpers'
import { silentLogger } from './silent-logger'

const MAPPINGS = 8_000 // an app-state contact sync of the size production saw (7,864), plus margin

const pairOf = (i: number) => ({ lid: `${90_000_000_000_000 + i}@lid`, pn: `1555${String(i).padStart(7, '0')}@s.whatsapp.net` })

/** Each mapping as Baileys' `lid-mapping.update` listener stores it (`Socket/chats.js` about 1129-1136): one call per event, all started in one synchronous burst, as `processSyncAction` emits them. */
const storm = (make: typeof makeLibSignalRepository) =>
	withStore(async (store, sql) => {
		const keys = addTransactionCapability(store.keys, silentLogger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 })
		const repository = make({ creds: initAuthCreds(), keys }, silentLogger)
		const failures: string[] = []
		await Promise.all(Array.from({ length: MAPPINGS }, (_v, i) => repository.lidMapping.storeLIDPNMappings([pairOf(i)]).catch((err: unknown) => void failures.push(String(err)))))
		const timer = await new Promise<string>((resolve) => {
			try {
				setTimeout(() => resolve('fired'), 0)
			} catch (err) {
				resolve(String(err))
			}
		})
		const rows = sql.all<{ n: number }>("SELECT COUNT(*) AS n FROM signal_keys WHERE type = 'lid-mapping'")[0]?.n
		const lookup = await repository.lidMapping.getLIDForPN(pairOf(MAPPINGS - 1).pn).catch((err: unknown) => String(err)) // a lookup caches what it read
		repository.close?.() // clears Baileys' cache, and with it every timer it set, as the socket's `end()` does
		return { failures: failures.length, firstFailure: failures[0], timer, rows, lookup }
	})

describe('the LID mapping cache', () => {
	it('stores every mapping of a large contact sync and leaves the object able to set a timer', async () => {
		expect(await storm(makeSignalRepository)).toEqual({ failures: 0, firstFailure: undefined, timer: 'fired', rows: 2 * MAPPINGS, lookup: pairOf(MAPPINGS - 1).lid })
	})

	it("is needed: Baileys' own cache sets a timer per entry, and past workerd's 10,000 every timer in the object throws", async () => {
		const result = await storm(makeLibSignalRepository)
		expect(result).toMatchObject({ failures: MAPPINGS - 5_000, rows: 2 * MAPPINGS }) // two timers a mapping: the 5,001st fails, after its rows were written
		expect(result.firstFailure).toMatch(/QuotaExceededError: You have exceeded the number of active timeouts you may set\. max active timeouts: 10000/)
		expect(result.timer).toMatch(/QuotaExceededError/) // the run's own timers, Baileys' query waits and its buffer's flush included
		expect(result.lookup).toMatch(/QuotaExceededError/)
	})
})
