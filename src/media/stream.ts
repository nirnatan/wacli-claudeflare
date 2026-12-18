import { getMediaKeys } from 'baileys'
import { createDecipheriv, createHmac, timingSafeEqual } from 'node:crypto'
import type { MediaFailure } from '../log'
import { MediaError } from './failure'

/** WhatsApp ends an encrypted file with the first 10 bytes of HMAC-SHA256(macKey, iv + ciphertext). */
export const MAC_BYTES = 10

type MediaKeys = Awaited<ReturnType<typeof getMediaKeys>>

const viewOf = (buffer: Buffer): Uint8Array => new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.length)

/**
 * Decrypts a file chunk by chunk and checks its MAC at the end. Custom, because Baileys' `downloadEncryptedContent` cannot do it: it decrypts but never
 * checks the MAC (`createHmac` is only in its upload path), and it leaves the last 10 bytes, the MAC, in a buffer nothing can read. The keys are
 * Baileys' own (`getMediaKeys`). The MAC can only be checked once the last byte is in, so a stream has passed its plaintext by then; a file small
 * enough to buffer is checked before any byte goes out. More than `limit` bytes of ciphertext is refused as it arrives, whatever the sender said the size was.
 */
class Decryptor {
	readonly #decipher
	readonly #hmac
	readonly #limit: number
	#held: Uint8Array = new Uint8Array(0) // the last bytes seen: the MAC, until more arrive after them
	#seen = 0

	constructor({ iv, cipherKey, macKey }: MediaKeys, limit: number) {
		this.#decipher = createDecipheriv('aes-256-cbc', cipherKey, iv)
		this.#hmac = createHmac('sha256', macKey as Uint8Array).update(iv) // `getMediaKeys` always derives all three keys; its type marks the MAC key optional
		this.#limit = limit
	}

	/** The plaintext this chunk completes. */
	update(chunk: Uint8Array): Uint8Array {
		this.#seen += chunk.byteLength
		if (this.#seen > this.#limit) throw new MediaError('too_large')
		const data = Buffer.concat([this.#held, chunk])
		const cut = Math.max(data.length - MAC_BYTES, 0)
		this.#held = data.subarray(cut)
		const body = data.subarray(0, cut)
		this.#hmac.update(body)
		return viewOf(this.#decipher.update(body))
	}

	/** The last of the plaintext, after the MAC has matched; throws `media_mac` when it has not. */
	final(): Uint8Array {
		const expected = this.#hmac.digest().subarray(0, MAC_BYTES)
		if (this.#held.length !== MAC_BYTES || !timingSafeEqual(expected, this.#held)) throw new MediaError('media_mac')
		try {
			return viewOf(this.#decipher.final())
		} catch {
			throw new MediaError('media_mac') // padding that is wrong after a MAC that matched cannot happen to a file WhatsApp made
		}
	}
}

/** Called once when the stream ends: the plaintext bytes it passed, and why it stopped short (absent for a complete file). */
export type MediaDone = (bytes: number, failure?: MediaFailure) => void

/**
 * The decrypted file as a stream, and a call of `done` once it ends: complete, failed, cancelled by its reader, or cut by `signal` (the time limit),
 * which is how the `media` line learns what a stream that outlives the command did. Written by hand, not as a `pipeThrough` of a `TransformStream`,
 * so one object counts the bytes, ends the stream and says so exactly once, whichever of a failure, a cancel and the time limit comes first. The
 * time limit ends it even when nobody is reading. The stream errors with a `MediaError`, and a read that fails any other way is `upstream`.
 */
export function decryptedStream(source: ReadableStream<Uint8Array>, keys: MediaKeys, limit: number, signal: AbortSignal, done: MediaDone): ReadableStream<Uint8Array> {
	const reader = source.getReader()
	const decryptor = new Decryptor(keys, limit)
	let bytes = 0
	let over = false
	let output: ReadableStreamDefaultController<Uint8Array>
	const fail = (cause: unknown) => {
		if (over) return
		over = true
		const failure = cause instanceof MediaError ? cause : new MediaError('upstream') // the time limit has its own listener, which runs before a read it cut can fail
		done(bytes, failure.code)
		output.error(failure)
		void reader.cancel().catch(() => {}) // the CDN's connection is let go
	}
	return new ReadableStream<Uint8Array>({
		start(controller) {
			output = controller
			signal.addEventListener('abort', () => fail(new MediaError('timeout')), { once: true })
		},
		async pull(controller) {
			for (;;) {
				let chunk: ReadableStreamReadResult<Uint8Array>
				let plain: Uint8Array
				try {
					chunk = await reader.read()
					if (over) return // the reader went away, or the time ran out, while this read was waiting
					plain = chunk.done ? decryptor.final() : decryptor.update(chunk.value)
				} catch (error) {
					fail(error)
					return
				}
				bytes += plain.length
				if (plain.length > 0) controller.enqueue(plain)
				if (chunk.done) {
					over = true
					done(bytes)
					controller.close()
					return
				}
				if (plain.length > 0) return // a chunk of the file goes out; the next is read when asked for
			}
		},
		async cancel(reason) {
			over = true
			done(bytes, 'aborted')
			await reader.cancel(reason)
		},
	})
}
