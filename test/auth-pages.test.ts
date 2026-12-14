import { describe, expect, it } from 'vitest'
import { FakeWhatsApp } from './fake-whatsapp'
import { AGENT_TEST_TOKEN, later, SPLIT_ENV, useFake, withEnv } from './helpers'
import { cookiePair, post, readPage, signIn, ui } from './ui-helpers'

const SAME = withEnv({ AGENT_TOKEN: 'test-token' })
const TOO_SHORT = withEnv({ AGENT_TOKEN: 'agent-key-too-short' })

const signInWith = (token: string, deploy?: Env) => ui('/ui/login', { method: 'POST', form: { token } }, deploy)
const account = async (name: string, deploy?: Env) => readPage(await ui(`/ui/accounts/${name}`, { cookie: await signIn() }, deploy))

describe('the pages, when the agent has its own token', () => {
	it('signs in with the API token, and sets a session that works', async () => {
		const res = await signInWith('test-token', SPLIT_ENV)
		expect(res.status).toBe(303)
		expect((await ui('/ui/accounts/page-split', { cookie: cookiePair(res) }, SPLIT_ENV)).status).toBe(200)
	})

	it('does not sign in with the agent token, and sets no cookie', async () => {
		const res = await signInWith(AGENT_TEST_TOKEN, SPLIT_ENV)
		expect(res.status).toBe(401)
		expect(res.headers.get('Set-Cookie')).toBeNull()
	})

	it('still starts a pairing, cancels it and logs out, from the pages', async () => {
		const name = 'page-split-pair'
		await useFake(name, new FakeWhatsApp(), (socket) => later(() => socket.offerQr('ref-1')))
		const cookie = await signIn()
		const started = await ui(`/ui/accounts/${name}/start`, { method: 'POST', form: { method: 'qr' }, cookie }, SPLIT_ENV)
		expect(started.status).toBe(303)
		const cancelled = await ui(`/ui/accounts/${name}/cancel`, { method: 'POST', form: {}, cookie }, SPLIT_ENV)
		expect(cancelled.status).toBe(303)
		const loggedOut = await ui(`/ui/accounts/${name}/logout`, { method: 'POST', form: {}, cookie }, SPLIT_ENV)
		expect(loggedOut.status).toBe(200)
		expect(await loggedOut.text()).not.toContain('cannot pair')
	})

	it('says the agent cannot pair or unlink', async () => {
		expect((await account('page-split-note', SPLIT_ENV)).text).toContain("An agent's key (AGENT_TOKEN) can read and sync. Pairing, cancelling and logging out are done on these pages only.")
	})
})

describe('the pages, before the owner sets AGENT_TOKEN', () => {
	it('reminds the owner that the API token is also the agent\'s key', async () => {
		expect((await account('page-shared-note')).text).toContain("AGENT_TOKEN is not set, so the API token is also accepted as an agent's key.")
	})

	it('still pairs from the pages', async () => {
		const name = 'page-shared-pair'
		await useFake(name, new FakeWhatsApp(), (socket) => later(() => socket.offerQr('ref-1')))
		expect((await post(`/ui/accounts/${name}/start`, await signIn(), { method: 'qr' })).status).toBe(303)
	})
})

describe('the pages, when AGENT_TOKEN is too short', () => {
	it('warns on the account page, and stays open, since only the API is affected', async () => {
		const page = await account('page-short', TOO_SHORT)
		expect(page.text).toContain('AGENT_TOKEN is shorter than 32 characters, so the API accepts no bearer token until it is replaced. These pages are not affected.')
		expect((await signInWith('test-token', TOO_SHORT)).status).toBe(303)
	})
})

describe('the pages, when AGENT_TOKEN is the API token', () => {
	it('closes every page, so a holder of the agent token cannot sign in, and says why', async () => {
		for (const [path, init] of [['/ui', {}], ['/ui/login', { method: 'POST', form: { token: 'test-token' } }], ['/ui/accounts/page-same', { cookie: await signIn() }]] as const) {
			const res = await ui(path, init, SAME)
			expect(res.status, path).toBe(500)
			const page = await readPage(res)
			expect(page.text).toContain('AGENT_TOKEN is the same value as API_TOKEN, so an agent holding it could sign in here.')
			expect(res.headers.get('Set-Cookie')).toBeNull()
		}
	})
})
