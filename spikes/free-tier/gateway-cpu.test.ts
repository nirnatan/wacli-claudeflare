import { env } from 'cloudflare:workers'
import { it } from 'vitest'
import gateway from '../src/gateway'
import { withQrSvg } from '../src/ui/qr'
import type { StatusResult } from '../src/wa/session'
import { signIn } from './ui-helpers'
import { realConsole } from '../src/log' // the console guard drops a plain console.log

// Times the gateway's QR page in local workerd: before, the gateway drew the QR on every load; after, the account sends the drawing.
// The account is a stub, so only the gateway's work is timed. workerd's clock ticks in whole ms, so the first load reads 0, 1, 2 ...

const QR = `2@${'r'.repeat(140)},${'n'.repeat(43)}=,${'i'.repeat(43)}=,${'a'.repeat(43)}=` // the shape and length of a real WhatsApp QR
const offered = (): StatusResult => ({ state: { kind: 'pairing', method: 'qr', startedAt: 0 }, pairing: { stage: 'offered', offer: { method: 'qr', qr: QR } } })
const accountAnswering = (status: () => unknown): Env =>
	({ ...env, ACCOUNT: { getByName: () => ({ execute: async () => ({ ok: true, value: status() }) }) } }) as unknown as Env

const drawnOnce = withQrSvg(offered())
const after = accountAnswering(() => drawnOnce)
const before = accountAnswering(() => withQrSvg(offered())) // a fresh offer each load, so this draws in the gateway every time, as the old page did
const T = Date.UTC(2026, 11, 14, 9, 30)
const paired = accountAnswering(() => ({
	state: { kind: 'paired', jid: '15550001111@s.whatsapp.net', pairedAt: T },
	sync: {
		lastSuccessAt: T, lastAttemptAt: T, lastOutcome: 'failed', lastError: { code: 'upstream', message: 'x' }, consecutiveFailures: 2, interruptedRuns: 1,
		running: null, nextSyncAt: T + 900_000, newestMessageAt: T, intervalMinutes: 15, budget: { day: '2026-12-14', rows: 60_000, limit: 70_000, left: 10_000 }, databaseSize: 850_000_000,
	},
}))

async function time(label: string, run: () => Promise<unknown>): Promise<void> {
	const started = performance.now()
	await run()
	const first = performance.now() - started
	for (let i = 0; i < 100; i++) await run()
	const loads = 500
	const warmStart = performance.now()
	for (let i = 0; i < loads; i++) await run()
	realConsole.log(`GATEWAY_CPU ${label.padEnd(44)} first load ${first.toFixed(0)} ms, warm mean ${((performance.now() - warmStart) / loads).toFixed(3)} ms`)
}

it('times the QR page in the gateway', async () => {
	const cookie = await signIn()
	const load = (account: Env) => async () => (await gateway.fetch(new Request('https://example.test/ui/accounts/default', { headers: { Cookie: cookie } }), account)).text()
	await time('after: the account sends the drawing', load(after)) // first, so its first load does not inherit a warm QR encoder
	await time('before: the gateway draws on every load', load(before))
	await time('the drawing alone, now done once per QR', async () => withQrSvg(offered()))
	await time('the paired page with its sync section', load(paired))
})
