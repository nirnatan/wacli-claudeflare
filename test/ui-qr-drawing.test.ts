import { env } from 'cloudflare:workers'
import { encode } from 'uqr'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeWhatsApp } from './fake-whatsapp'
import { asPages, captureLogs, later, useFake } from './helpers'
import { decodeQr, inObject, post, readPage, signIn, ui } from './ui-helpers'

vi.mock('uqr', async (original) => {
	const real = await original<typeof import('uqr')>()
	return { ...real, encode: vi.fn(real.encode) }
})

const draws = vi.mocked(encode)

beforeEach(() => {
	draws.mockClear()
})

const pageEnv = (offer: object): Env => ({
	...env,
	ACCOUNT: {
		getByName: () => ({ execute: async () => ({ ok: true, value: { state: { kind: 'pairing', method: 'qr', startedAt: 0 }, pairing: { stage: 'offered', offer }, serviceMode: 'read-only', apiKeys: [], pageAuth: { password: null, access: null } } }) }),
	} as unknown as Env['ACCOUNT'],
})

describe('where the QR is drawn', () => {
	it('the gateway puts the account’s drawing on the page as it is and draws nothing itself', async () => {
		const svg = '<svg xmlns="http://www.w3.org/2000/svg" id="drawn-in-the-account"></svg>'
		const page = await readPage(await ui('/ui/accounts/ui-qr-gateway', { cookie: await signIn() }, pageEnv({ method: 'qr', qr: 'ref-from-whatsapp', svg })))
		expect(page.text).toContain(`<div class="qr" role="img" aria-label="WhatsApp pairing QR code">${svg}</div>`)
		expect(draws).not.toHaveBeenCalled()
	})

	it('the gateway says the QR is too long to draw when the account sent null for the drawing', async () => {
		const page = await readPage(await ui('/ui/accounts/ui-qr-gateway-long', { cookie: await signIn() }, pageEnv({ method: 'qr', qr: 'ref-from-whatsapp', svg: null })))
		expect(page.error).toBe('WhatsApp offered a QR code too long to draw. Cancel and pair with a code instead.')
		expect(draws).not.toHaveBeenCalled()
	})

	it('the gateway fails loudly, and does not claim the QR is too long, when the account sent no drawing field', async () => {
		const lines = captureLogs()
		const res = await ui('/ui/accounts/ui-qr-gateway-missing', { cookie: await signIn() }, pageEnv({ method: 'qr', qr: 'ref-from-whatsapp' }))
		expect(lines).toEqual([{ kind: 'unexpected', surface: 'page', outcome: 'error', error: { code: 'internal', message: 'the pairing page was given a QR offer the account did not draw' } }])
		vi.restoreAllMocks()
		expect(res.status).toBe(500)
		expect((await readPage(res)).title).toBe('Something went wrong')
	})

	it('a refused start re-renders the page with the drawn QR of the pairing in progress', async () => {
		const name = 'ui-qr-refused-start'
		await useFake(name, new FakeWhatsApp(), (socket) => later(() => socket.offerQr('ref-refused')))
		const cookie = await signIn()
		await post(`/ui/accounts/${name}/start`, cookie, { method: 'qr' })
		const res = await post(`/ui/accounts/${name}/start`, cookie, { method: 'code', phone: '1' })
		expect(res.status).toBe(400)
		const page = await res.text()
		expect(decodeQr(page)).toBe('ref-refused')
		expect(page).not.toContain('too long to draw')
	})

	it('the account draws each QR once however often the page reloads, again when it rotates, and not for the API', async () => {
		const name = 'ui-qr-once'
		const wa = new FakeWhatsApp()
		await useFake(name, wa, (socket) => later(() => socket.offerQr('ref-1')))
		const cookie = await signIn()
		await post(`/ui/accounts/${name}/start`, cookie, { method: 'qr' })

		for (let load = 0; load < 20; load++) expect(decodeQr(await (await ui(`/ui/accounts/${name}`, { cookie })).text())).toBe('ref-1')
		expect(draws).toHaveBeenCalledTimes(1)

		const status = await (await asPages(name, 'auth.status')).json() // the pages' status without drawQr: an API client draws from the text
		expect(status).toMatchObject({ pairing: { stage: 'offered', offer: { method: 'qr', qr: 'ref-1' } } })
		expect(JSON.stringify(status)).not.toContain('svg')
		expect(draws).toHaveBeenCalledTimes(1)

		await inObject(name, () => wa.last.offerQr('ref-2'))
		for (let load = 0; load < 3; load++) expect(decodeQr(await (await ui(`/ui/accounts/${name}`, { cookie })).text())).toBe('ref-2')
		expect(draws).toHaveBeenCalledTimes(2)
	})

	it('a new pairing draws its QR afresh, even with the same text as a cancelled one', async () => {
		const name = 'ui-qr-cancelled'
		const wa = new FakeWhatsApp()
		await useFake(name, wa, (socket) => later(() => socket.offerQr('same-ref')))
		const cookie = await signIn()
		await post(`/ui/accounts/${name}/start`, cookie, { method: 'qr' })
		expect(decodeQr(await (await ui(`/ui/accounts/${name}`, { cookie })).text())).toBe('same-ref')
		await post(`/ui/accounts/${name}/cancel`, cookie)
		expect((await readPage(await ui(`/ui/accounts/${name}`, { cookie }))).title).toBe(`${name}: Not paired`)

		await post(`/ui/accounts/${name}/start`, cookie, { method: 'qr' })
		expect(decodeQr(await (await ui(`/ui/accounts/${name}`, { cookie })).text())).toBe('same-ref')
		expect(draws).toHaveBeenCalledTimes(2)
	})
})
