// Setup file for unit-gateway, whose test files share modules and Durable Object storage (`isolate: false`).
// Each file starts from what a fresh isolate gives it: no stored page sign-in or API key, no cached answers.
import { env } from 'cloudflare:workers'
import { abortAllDurableObjects, runInDurableObject } from 'cloudflare:test'
import { afterAll, beforeAll, vi } from 'vitest'
import type { Account } from '../src/account'
import { DEFAULT_ACCOUNT } from '../src/account-name'
import { forgetDeploymentAuth } from '../src/deployment-auth'
import { forgetWaVersion } from '../src/wa/socket-options'

beforeAll(async () => {
	await runInDurableObject(env.ACCOUNT.getByName(DEFAULT_ACCOUNT), (_account: Account, state: DurableObjectState) => {
		state.storage.sql.exec('DELETE FROM page_auth') // the one row the gateway reads for every account's pages
		state.storage.sql.exec('DELETE FROM api_keys')
	})
	await abortAllDurableObjects() // an object's memory, such as the password throttle, starts fresh too
	forgetDeploymentAuth()
	forgetWaVersion()
})

afterAll(() => { // a spy, a stubbed global or fake timers a file forgot would reach the next file
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
	vi.useRealTimers()
})
