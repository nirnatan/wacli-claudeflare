// Stand-in for the `ws` package, which does not run in workerd. Backed by fetch() with an Upgrade header.
import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'

interface ShimOptions {
	origin?: string
	headers?: Record<string, string>
}

type RuntimeSocket = NonNullable<Response['webSocket']>

/** Frames this isolate's sockets have written. A send that fails with no frame written since it began cannot have reached WhatsApp; any frame written (a prekey query, a receipt) makes the outcome unknown. The count is isolate-wide, so another account's frames can only turn "not sent" into "unknown", which fails safe. */
export const frames = { written: 0 }

const toError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)))

class WsShim extends EventEmitter {
	static readonly CONNECTING = 0
	static readonly OPEN = 1
	static readonly CLOSING = 2
	static readonly CLOSED = 3

	readyState: number = WsShim.CONNECTING
	private socket: RuntimeSocket | null = null

	constructor(url: string | URL, options: ShimOptions = {}) {
		super()
		const headers: Record<string, string> = { ...options.headers, Upgrade: 'websocket' }
		if (options.origin) headers.Origin = options.origin
		void this.connect(String(url).replace(/^ws(s?):/, 'http$1:'), headers)
	}

	private async connect(url: string, headers: Record<string, string>): Promise<void> {
		let socket: RuntimeSocket
		try {
			const response = await fetch(url, { headers })
			if (!response.webSocket) throw new Error(`websocket upgrade refused, status ${response.status}`)
			socket = response.webSocket
		} catch (err) {
			this.fail(err)
			return
		}
		socket.binaryType = 'arraybuffer'
		socket.accept()
		socket.addEventListener('message', (event) => {
			const data: unknown = event.data
			this.emit('message', typeof data === 'string' ? Buffer.from(data) : Buffer.from(data as ArrayBuffer))
		})
		socket.addEventListener('close', (event) => {
			this.readyState = WsShim.CLOSED
			this.emit('close', event.code, event.reason)
		})
		socket.addEventListener('error', () => this.emit('error', new Error('websocket error')))
		this.socket = socket
		if (this.readyState === WsShim.CLOSING) {
			socket.close(1000)
			return
		}
		this.readyState = WsShim.OPEN
		this.emit('open')
	}

	private fail(err: unknown): void {
		this.readyState = WsShim.CLOSED
		const error = toError(err)
		if (this.listenerCount('error') > 0) this.emit('error', error)
		this.emit('close', 1006, error.message)
	}

	send(data: string | ArrayBuffer | ArrayBufferView, callback?: (err?: Error) => void): void {
		try {
			if (!this.socket || this.readyState !== WsShim.OPEN) throw new Error('websocket is not open')
			this.socket.send(data)
			frames.written++
		} catch (err) {
			const error = toError(err)
			if (!callback) throw error
			callback(error)
			return
		}
		callback?.()
	}

	close(code = 1000, reason?: string): void {
		if (this.readyState >= WsShim.CLOSING) return
		this.readyState = WsShim.CLOSING
		this.socket?.close(code, reason)
	}

	terminate(): void {
		this.close()
	}
}

export default WsShim
export { WsShim as WebSocket }
