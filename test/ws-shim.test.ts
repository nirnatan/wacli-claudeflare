import { Buffer } from 'node:buffer'
import { inject, describe, expect, it } from 'vitest'
import WsShim from '../src/wa/ws-shim'

const url = (path: string) => `ws://127.0.0.1:${inject('wsPort')}${path}`

type Observed = { events: string[]; messages: Buffer[]; closeArgs?: [number, string] }

function observe(socket: WsShim): Promise<Observed> {
	const seen: Observed = { events: [], messages: [] }
	return new Promise((resolve) => {
		socket.on('open', () => seen.events.push('open'))
		socket.on('error', () => seen.events.push('error'))
		socket.on('message', (data: Buffer) => {
			seen.events.push('message')
			seen.messages.push(data)
		})
		socket.on('close', (code: number, reason: string) => {
			seen.events.push('close')
			seen.closeArgs = [code, reason]
			resolve(seen)
		})
	})
}

const once = <T>(socket: WsShim, event: string) =>
	new Promise<T>((resolve) => socket.once(event, (value: T) => resolve(value)))

async function shutDown(socket: WsShim): Promise<void> {
	const closed = once(socket, 'close')
	socket.close()
	await closed
}

describe('ws shim', () => {
	it('emits open and reports readyState OPEN', async () => {
		const socket = new WsShim(url('/echo'))
		expect(socket.readyState).toBe(WsShim.CONNECTING)
		await once(socket, 'open')
		expect(socket.readyState).toBe(WsShim.OPEN)
		await shutDown(socket)
	})

	it('delivers a server binary frame as a Buffer with the same bytes', async () => {
		const socket = new WsShim(url('/push'))
		const data = await once<Buffer>(socket, 'message')
		expect(Buffer.isBuffer(data)).toBe(true)
		expect([...data]).toEqual([0, 1, 2, 253, 254, 255])
		await shutDown(socket)
	})

	it('sends a binary frame the server receives intact', async () => {
		const socket = new WsShim(url('/echo'))
		await once(socket, 'open')
		const reply = once<Buffer>(socket, 'message')
		socket.send(new Uint8Array([9, 8, 7, 0, 255]))
		expect([...(await reply)]).toEqual([9, 8, 7, 0, 255])
		await shutDown(socket)
	})

	it('passes the Origin header to the server', async () => {
		const socket = new WsShim(url('/origin'), { origin: 'https://web.example.test' })
		expect((await once<Buffer>(socket, 'message')).toString()).toBe('https://web.example.test')
		await shutDown(socket)
	})

	it('emits close with the server close code', async () => {
		const socket = new WsShim(url('/close'))
		const seen = await observe(socket)
		expect(seen.closeArgs?.[0]).toBe(4001)
		expect(seen.events.at(-1)).toBe('close')
		expect(socket.readyState).toBe(WsShim.CLOSED)
	})

	it('emits error then close, never open, when nothing is listening', async () => {
		const socket = new WsShim('ws://127.0.0.1:1/')
		const seen = await observe(socket)
		expect(seen.events).toEqual(['error', 'close'])
		expect(socket.readyState).toBe(WsShim.CLOSED)
	})
})
