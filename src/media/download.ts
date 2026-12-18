import { DEFAULT_ORIGIN, getMediaKeys } from 'baileys'
import type { MediaFailure } from '../log'
import { MediaError } from './failure'
import type { MediaPart } from './part'
import { decryptedStream, MAC_BYTES } from './stream'
import type { MediaDone } from './stream'

const PADDING = 16 // AES-CBC pads to a whole block

/**
 * One request to WhatsApp's CDN for the encrypted file, and the stream of its decrypted bytes. A 404 or 410 is `not_found` (WhatsApp dropped the
 * file; getting it back needs the phone to upload it again), any other refusal `upstream`. Redirects are not followed: the CDN does not redirect,
 * and a followed one is a place for the request to go that the message chose. `cap` is the most plaintext the caller takes: a sender who said the
 * file is bigger is refused before a byte is fetched, and one who lied is cut as the bytes arrive. Every failure, before or after the stream exists,
 * is a `MediaError`, and `done` is called exactly once, when the download ends, with the time limit already cleared.
 */
export async function openMedia(part: MediaPart, cap: number, timeoutMs: number, done: MediaDone): Promise<ReadableStream<Uint8Array>> {
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), timeoutMs)
	const end: MediaDone = (bytes, failure) => {
		clearTimeout(timer)
		done(bytes, failure)
	}
	try {
		if (!part.location) throw new MediaError('not_found')
		if (part.size !== null && part.size > cap) throw new MediaError('too_large')
		const limit = cap + MAC_BYTES + PADDING
		const keys = await getMediaKeys(part.mediaKey, part.type)
		const response = await fetch(part.location, { headers: { Origin: DEFAULT_ORIGIN }, redirect: 'manual', signal: controller.signal })
		const length = Number(response.headers.get('content-length') ?? Number.NaN)
		const refusal: MediaFailure | null = response.status === 404 || response.status === 410 ? 'not_found' : !response.ok || !response.body ? 'upstream' : length > limit ? 'too_large' : null
		if (refusal) {
			await response.body?.cancel() // nothing reads it, so the connection is let go
			throw new MediaError(refusal)
		}
		return decryptedStream(response.body as ReadableStream<Uint8Array>, keys, limit, controller.signal, end)
	} catch (error) {
		const failure = error instanceof MediaError ? error : new MediaError(controller.signal.aborted ? 'timeout' : 'upstream')
		end(0, failure.code)
		throw failure
	}
}
