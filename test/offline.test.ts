import { afterEach, expect, it } from 'vitest'
import { forgetWaVersion } from '../src/wa/socket-options'
import { WebSocket } from '../src/wa/ws-shim'
import { api, failure } from './helpers'

afterEach(() => {
	forgetWaVersion()
})

it('answers a request for an outside host itself', async () => {
	const res = await fetch('https://web.whatsapp.com/sw.js')
	expect([res.status, res.statusText]).toEqual([502, 'unit tests have no network'])
})

it('refuses the WebSocket Baileys would open to WhatsApp', async () => {
	const ws = new WebSocket('wss://web.whatsapp.com/ws/chat')
	const error = await new Promise((resolve) => ws.on('error', resolve))
	expect(String(error)).toBe('Error: websocket upgrade refused, status 502')
})

it('fails a pairing for an account without a fake, instead of reaching WhatsApp', async () => {
	const started = await api('/v1/accounts/unfaked/pairing', { method: 'POST', body: '{"method":"qr"}' })
	expect(started.status).toBe(502)
	expect(await started.json()).toEqual(failure('upstream'))
})

