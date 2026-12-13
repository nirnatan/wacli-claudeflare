import { Buffer } from 'node:buffer'
import { inject, afterEach, describe, expect, it, vi } from 'vitest'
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

afterEach(() => {
	vi.restoreAllMocks()
})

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

	it('closes with 1006 and raises no unhandled error when the server refuses the upgrade and nothing listens for errors', async () => {
		const socket = new WsShim(url('/refuse'))
		const closed = once<number>(socket, 'close')
		expect(await closed).toBe(1006)
		expect(socket.readyState).toBe(WsShim.CLOSED)
	})

	it('reports the refusal status in the close reason', async () => {
		const socket = new WsShim(url('/refuse'))
		const seen = await observe(socket)
		expect(seen.closeArgs).toEqual([1006, 'websocket upgrade refused, status 401'])
		expect(seen.events).toEqual(['error', 'close'])
	})

	it('wraps a failure that is not an Error', async () => {
		vi.spyOn(globalThis, 'fetch').mockRejectedValue('plain failure')
		const socket = new WsShim(url('/echo'))
		const seen = await observe(socket)
		expect(seen.closeArgs).toEqual([1006, 'plain failure'])
	})

	it('closes the connection as soon as it opens when close() was called while connecting', async () => {
		const socket = new WsShim(url('/echo'))
		const seen = observe(socket)
		socket.close()
		expect(socket.readyState).toBe(WsShim.CLOSING)
		const { events, closeArgs } = await seen
		expect(events).toEqual(['close'])
		expect(closeArgs?.[0]).toBe(1000)
		expect(socket.readyState).toBe(WsShim.CLOSED)
	})

	it('passes the close code and reason to the server', async () => {
		const socket = new WsShim(url('/echo'))
		await once(socket, 'open')
		const closed = once<number>(socket, 'close')
		socket.close(4000, 'done')
		expect(await closed).toBe(4000)
	})

	it('ignores a second close() and a close() after the socket closed', async () => {
		const socket = new WsShim(url('/echo'))
		await once(socket, 'open')
		const seen = observe(socket)
		socket.close()
		socket.close(4000)
		const { events, closeArgs } = await seen
		socket.close()
		expect(events).toEqual(['close'])
		expect(closeArgs?.[0]).toBe(1000)
	})

	it('terminates by closing the connection', async () => {
		const socket = new WsShim(url('/echo'))
		await once(socket, 'open')
		const closed = once(socket, 'close')
		socket.terminate()
		await closed
		expect(socket.readyState).toBe(WsShim.CLOSED)
	})

	it('calls the send callback without an error once the frame is sent', async () => {
		const socket = new WsShim(url('/echo'))
		await once(socket, 'open')
		const callback = vi.fn()
		socket.send(new Uint8Array([1]), callback)
		expect(callback).toHaveBeenCalledExactlyOnceWith()
		await shutDown(socket)
	})

	it('throws from send() before the socket is open when there is no callback', () => {
		const socket = new WsShim(url('/echo'))
		expect(() => socket.send('early')).toThrow('websocket is not open')
		socket.close()
	})

	it('hands the send error to the callback instead of throwing', () => {
		const socket = new WsShim(url('/echo'))
		const callback = vi.fn()
		expect(() => socket.send('early', callback)).not.toThrow()
		expect(callback).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'websocket is not open' }))
		socket.close()
	})
})
