import { initAuthCreds } from 'baileys'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { forgetWaVersion, latestWaVersion, VERSION_CACHE_MS } from '../src/wa/socket-options'

const { createWaSocket } = await vi.importActual<typeof import('../src/wa/socket-options')>('../src/wa/socket-options') // the setup file replaces it with a refusal

const SW_JS = 'self.x={"client_revision":1012345678}'

const serve = (body: string, status = 200) =>
	vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(body, { status }))

const live = () => new AbortController().signal

beforeEach(() => {
	vi.useFakeTimers()
	forgetWaVersion()
})

afterEach(() => {
	vi.restoreAllMocks()
	vi.useRealTimers()
})

describe('the WhatsApp Web version', () => {
	it('is fetched once per ten minutes', async () => {
		const fetch = serve(SW_JS)
		expect(await latestWaVersion(live())).toEqual({ ok: true, version: [2, 3000, 1012345678] })
		await latestWaVersion(live())
		expect(fetch).toHaveBeenCalledTimes(1)
		vi.advanceTimersByTime(VERSION_CACHE_MS)
		await latestWaVersion(live())
		expect(fetch).toHaveBeenCalledTimes(2)
	})

	it.each([
		['a failed fetch', 'unavailable', 503],
		["Baileys' fallback", 'no revision here', 200],
	])('is not cached after %s', async (_case, body, status) => {
		const fetch = serve(body, status)
		expect(await latestWaVersion(live())).toMatchObject({ ok: false })
		serve(SW_JS)
		expect(await latestWaVersion(live())).toMatchObject({ ok: true })
		expect(fetch).toHaveBeenCalledTimes(2)
	})

	it('reports a network failure with its message and does not cache it', async () => {
		vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'))
		expect(await latestWaVersion(live())).toEqual({ ok: false, error: 'network down' })
		serve(SW_JS)
		expect(await latestWaVersion(live())).toMatchObject({ ok: true })
	})

	it('passes the abort signal to the fetch', async () => {
		const fetch = serve(SW_JS)
		const signal = live()
		await latestWaVersion(signal)
		expect(fetch.mock.calls[0]?.[1]?.signal).toBe(signal)
	})
})

describe('createWaSocket', () => {
	it('builds no socket once the signal is aborted', async () => {
		serve(SW_JS)
		await latestWaVersion(live())
		const controller = new AbortController()
		controller.abort(new Error('cancelled'))
		await expect(createWaSocket({ creds: initAuthCreds(), keys: { get: () => ({}), set: () => {} } }, controller.signal)).rejects.toThrow('cancelled')
	})
})
