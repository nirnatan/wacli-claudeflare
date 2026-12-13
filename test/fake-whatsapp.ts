import { EventEmitter } from 'node:events'
import { DisconnectReason } from 'baileys'
import type { AuthenticationCreds } from 'baileys'
import { describeError } from '../src/wa/errors'
import type { CreateSocket, WaSocket } from '../src/wa/socket-options'

const boom = (statusCode: number, message: string) => Object.assign(new Error(message), { output: { statusCode } })

export const hang = <T>(): Promise<T> => new Promise<T>(() => {})

export const fail = (message: string) => (): Promise<never> => Promise.reject(new Error(message))

/**
 * Copies what Baileys' socket does that the session relies on; the test plays WhatsApp's side.
 * It runs none of Baileys' own code: `requestPairingCode` returns a fixed code without deriving the pairing key,
 * so a runtime limit such as Cloudflare's PBKDF2 cap never shows here. `test/pairing-key.test.ts` runs the real function.
 */
export class FakeSocket implements WaSocket {
	readonly ev = new EventEmitter()
	readonly calls: string[] = []
	readonly creds: AuthenticationCreds
	sendLogout: () => Promise<void> = async () => {}
	sendPairingRequest: () => Promise<string> = async () => 'ABCD1234'
	#closed = false

	constructor(creds: AuthenticationCreds) {
		this.creds = creds
		this.ev.on('creds.update', (update: Partial<AuthenticationCreds>) => Object.assign(creds, update)) // registered inside makeWASocket, before any caller
	}

	get closed(): boolean {
		return this.#closed
	}

	end(error: Error | undefined): void {
		if (this.#closed) return
		this.#closed = true
		this.calls.push('end')
		queueMicrotask(() => this.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error, date: new Date() } })) // Baileys emits after awaiting the ws close
	}

	async logout(): Promise<void> {
		this.calls.push('logout')
		await this.sendLogout()
		this.end(boom(DisconnectReason.loggedOut, 'Intentional Logout'))
	}

	requestPairingCode(phone: string): Promise<string> {
		this.calls.push(`code:${phone}`)
		this.creds.me = { id: `${phone}@s.whatsapp.net`, name: '~' }
		this.ev.emit('creds.update', this.creds)
		return this.sendPairingRequest()
	}

	offerQr(qr: string): void {
		this.ev.emit('connection.update', { qr })
	}

	accept(jid: string): void {
		this.ev.emit('creds.update', { me: { id: jid }, account: { details: new Uint8Array([1]) }, platform: 'web' })
		this.ev.emit('connection.update', { isNewLogin: true, qr: undefined })
	}

	open(): void {
		this.ev.emit('creds.update', { me: { ...this.creds.me, lid: '1@lid' } })
		this.ev.emit('connection.update', { connection: 'open' })
	}

	close(statusCode: number, message = 'closed by WhatsApp'): void {
		this.end(boom(statusCode, message))
	}
}

export class FakeWhatsApp {
	readonly sockets: FakeSocket[] = []
	fetchVersion: (signal: AbortSignal) => Promise<void> = async () => {}

	readonly createSocket: CreateSocket = async ({ creds }, signal) => {
		try {
			await this.fetchVersion(signal)
		} catch (err) {
			return { ok: false, stage: 'version', error: describeError(err) }
		}
		signal.throwIfAborted()
		const socket = new FakeSocket(creds)
		this.sockets.push(socket)
		return { ok: true, socket, version: [2, 3000, 1] }
	}

	get last(): FakeSocket {
		const socket = this.sockets.at(-1)
		if (!socket) throw new Error('no socket was created')
		return socket
	}
}
