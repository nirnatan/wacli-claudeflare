import { downloadContentFromMessage, getMediaKeys, proto } from 'baileys'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bytesResponse, dispositionOf, mimeOf, nameOf } from '../../src/media/answer'
import { lineText, MediaError, refusalOf } from '../../src/media/failure'
import { mediaPartOf } from '../../src/media/part'
import { decryptedStream } from '../../src/media/stream'
import { bytesOf, CDN, DIRECT_PATH, encrypt, serveCdn } from './helpers'

afterEach(() => {
	vi.restoreAllMocks()
})

const keysOf = async (mediaKey: Uint8Array, type: 'image' | 'video' = 'image') => getMediaKeys(mediaKey, type)
const streamOf = (...chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({ start: (controller) => { for (const chunk of chunks) controller.enqueue(chunk); controller.close() } })
const slices = (bytes: Uint8Array, size: number) => Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.slice(i * size, (i + 1) * size))
const collect = async (stream: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(stream).arrayBuffer())
const never = new AbortController().signal
/** What `decryptedStream` made of these bytes, and each call of `done`. */
async function decrypted(blob: Uint8Array, mediaKey: Uint8Array, limit = 1_000_000, size = blob.length) {
	const ends: unknown[][] = []
	const stream = decryptedStream(streamOf(...slices(blob, size)), await keysOf(mediaKey), limit, never, (...end) => ends.push(end))
	return { stream, ends }
}
const failsWith = async (stream: ReadableStream<Uint8Array>) => collect(stream).then(() => undefined, (error: unknown) => (error as MediaError).code)

describe('the decryption', () => {
	it('gives what Baileys\' own download gives for the same file, however the bytes are cut into chunks', async () => {
		const file = await encrypt(bytesOf(70_001), 'image')
		serveCdn(() => ({ body: file.blob }))
		const baileys = await collect(Readable.toWeb(await downloadContentFromMessage({ mediaKey: file.mediaKey, directPath: DIRECT_PATH }, 'image')) as unknown as ReadableStream<Uint8Array>)
		expect(baileys).toEqual(file.plain) // the file the helper made is the one WhatsApp's format describes
		for (const size of [1, 7, 10, 11, 16, 17, 4_096, file.blob.length]) {
			const { stream, ends } = await decrypted(file.blob, file.mediaKey, 1_000_000, size)
			expect(await collect(stream), `chunks of ${size}`).toEqual(baileys)
			expect(ends).toEqual([[file.plain.length]])
		}
	})

	it('refuses a MAC that is not the file\'s, at the end, and says so once', async () => {
		const file = await encrypt(bytesOf(1_000), 'image')
		const wrong = Uint8Array.from(file.blob, (byte, i) => (i === file.blob.length - 10 ? byte ^ 1 : byte)) // the first byte of the MAC
		const { stream, ends } = await decrypted(wrong, file.mediaKey)
		expect(await failsWith(stream)).toBe('media_mac')
		expect(ends).toEqual([[expect.any(Number), 'media_mac']])
	})

	it('refuses the MAC of a key that is not the file\'s', async () => {
		const file = await encrypt(bytesOf(1_000), 'image')
		const other = await encrypt(bytesOf(1_000), 'image')
		expect(await failsWith((await decrypted(file.blob, other.mediaKey)).stream)).toBe('media_mac')
	})

	it('refuses more bytes than its limit, at the chunk that passes it and not before', async () => {
		const file = await encrypt(bytesOf(1_000), 'image')
		expect(await failsWith((await decrypted(file.blob, file.mediaKey, file.blob.length)).stream)).toBeUndefined()
		const over = await decrypted(file.blob, file.mediaKey, file.blob.length - 1)
		expect(await failsWith(over.stream)).toBe('too_large')
		expect(over.ends).toEqual([[expect.any(Number), 'too_large']])
	})

	it('ends a stream whose source fails as `upstream`, once', async () => {
		const keys = await keysOf(new Uint8Array(32).fill(1))
		const ends: unknown[][] = []
		const limit = new AbortController()
		const source = new ReadableStream<Uint8Array>({ pull: (controller) => controller.error(new TypeError('Network connection lost')) })
		expect(await failsWith(decryptedStream(source, keys, 1_000_000, limit.signal, (...end) => ends.push(end)))).toBe('upstream')
		limit.abort() // the time limit coming after the end changes nothing
		expect(ends).toEqual([[0, 'upstream']])
	})

	it('reports a stream its reader cancelled, once, and cancels the source', async () => {
		const keys = await keysOf(new Uint8Array(32).fill(1))
		const ends: unknown[][] = []
		const cancelled = vi.fn()
		const source = new ReadableStream<Uint8Array>({ pull: (controller) => controller.enqueue(new Uint8Array(64)), cancel: cancelled })
		const reader = decryptedStream(source, keys, 1_000_000, never, (...end) => ends.push(end)).getReader()
		await reader.read()
		await reader.cancel()
		expect(ends).toEqual([[expect.any(Number), 'aborted']])
		expect(cancelled).toHaveBeenCalledOnce()
	})

	it('ends at the time limit even when nobody reads, as `timeout`, once, and lets the source go', async () => {
		const keys = await keysOf(new Uint8Array(32).fill(1))
		const ends: unknown[][] = []
		const cancelled = vi.fn()
		const limit = new AbortController()
		const source = new ReadableStream<Uint8Array>({ cancel: cancelled })
		const stream = decryptedStream(source, keys, 1_000_000, limit.signal, (...end) => ends.push(end))
		limit.abort()
		limit.abort()
		expect(await failsWith(stream)).toBe('timeout')
		expect(ends).toEqual([[0, 'timeout']])
		expect(cancelled).toHaveBeenCalledOnce()
	})

	it('is `timeout` and not `upstream` when the read that failed was cut by the time limit', async () => {
		const keys = await keysOf(new Uint8Array(32).fill(1))
		const limit = new AbortController()
		const source = new ReadableStream<Uint8Array>({ pull: () => new Promise((_resolve, reject) => limit.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))) })
		const stream = decryptedStream(source, keys, 1_000_000, limit.signal, () => {})
		const read = stream.getReader().read()
		await new Promise((resolve) => setTimeout(resolve, 5))
		limit.abort()
		await expect(read).rejects.toMatchObject({ code: 'timeout' })
	})
})

describe('a stream whose reader goes away while a read is waiting', () => {
	it('is reported once, as cancelled, and writes nothing after it', async () => {
		const keys = await keysOf(new Uint8Array(32).fill(1))
		const ends: unknown[][] = []
		let wake: (() => void) | undefined
		const source = new ReadableStream<Uint8Array>({ pull: () => new Promise<void>((resolve) => (wake = resolve)) }) // a read that is never answered
		const reader = decryptedStream(source, keys, 1_000, never, (...end) => ends.push(end)).getReader()
		const pending = reader.read()
		await new Promise((resolve) => setTimeout(resolve, 10))
		await reader.cancel()
		await expect(pending).resolves.toEqual({ done: true, value: undefined })
		wake?.()
		await new Promise((resolve) => setTimeout(resolve, 10))
		expect(ends).toEqual([[0, 'aborted']])
	})
})

describe('what a failure is called, and what the caller is told', () => {
	it.each([
		['media_mac', 'upstream', 'the file did not pass its integrity check'],
		['not_found', 'not_found', 'WhatsApp no longer has the file'],
		['upstream', 'upstream', 'WhatsApp could not send the file'],
		['timeout', 'timeout', 'WhatsApp did not send the file in time'],
		['too_large', 'params', 'this file is larger than the service downloads'],
		['aborted', 'upstream', 'the reader went away before the end'],
	] as const)('%s is %s to the caller and "%s" in the line', (failure, code, line) => {
		expect(refusalOf(failure)).toMatchObject({ code })
		expect(lineText(failure)).toBe(line)
		expect(new MediaError(failure).code).toBe(failure)
	})
})

describe('the part of a message that is a file', () => {
	const raw = (message: proto.IMessage) => proto.WebMessageInfo.encode(proto.WebMessageInfo.fromObject({ key: { remoteJid: 'a@s.whatsapp.net', id: 'X' }, message })).finish()
	const block = { mediaKey: new Uint8Array(32).fill(3), directPath: DIRECT_PATH, mimetype: 'image/jpeg', fileLength: 12 }

	it('is read through the wrappers Baileys unwraps: an ephemeral message and a view-once one', () => {
		expect(mediaPartOf(raw({ ephemeralMessage: { message: { imageMessage: block } } }))).toMatchObject({ type: 'image', size: 12, mime: 'image/jpeg', location: new URL(`${CDN}${DIRECT_PATH}`) })
		expect(mediaPartOf(raw({ viewOnceMessage: { message: { videoMessage: block } } }))).toMatchObject({ type: 'video' })
	})

	it.each([
		['a text', { conversation: 'hello' }],
		['a location', { locationMessage: { degreesLatitude: 1, degreesLongitude: 2 } }],
		['a contact', { contactMessage: { displayName: 'x' } }],
		['a media block with no key', { imageMessage: { directPath: DIRECT_PATH } }],
		['a media block with an empty key', { imageMessage: { directPath: DIRECT_PATH, mediaKey: new Uint8Array(0) } }],
	])('is none for %s', (_what, message) => {
		expect(mediaPartOf(raw(message))).toBeNull()
	})

	it('is none for a message with no content at all', () => {
		expect(mediaPartOf(proto.WebMessageInfo.encode(proto.WebMessageInfo.fromObject({ key: { id: 'X' } })).finish())).toBeNull()
	})

	it('has no size, type, name or hash when the sender gave none', () => {
		expect(mediaPartOf(raw({ imageMessage: { mediaKey: block.mediaKey, directPath: DIRECT_PATH } }))).toMatchObject({ size: null, mime: null, fileName: null, sha256: null })
	})

	it('carries the hash the sender stated, as base64, and none that is not 32 bytes', () => {
		expect(mediaPartOf(raw({ imageMessage: { ...block, fileSha256: new Uint8Array(32).fill(1) } }))?.sha256).toBe(Buffer.alloc(32, 1).toString('base64'))
		expect(mediaPartOf(raw({ imageMessage: { ...block, fileSha256: new Uint8Array(5) } }))?.sha256).toBeNull()
	})
})

describe('what a download is called and typed as', () => {
	it.each([
		['image/jpeg', 'image/jpeg'],
		['IMAGE/PNG', 'image/png'],
		['audio/ogg; codecs=opus', 'audio/ogg'],
		['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
		['text/html\r\nSet-Cookie: x=1', 'application/octet-stream'],
		['text/html"><script>', 'application/octet-stream'],
		['image', 'application/octet-stream'],
		['', 'application/octet-stream'],
		[null, 'application/octet-stream'],
		[`a/${'b'.repeat(80)}`, 'application/octet-stream'],
	])('types %j as %s', (given, typed) => {
		expect(mimeOf(given)).toBe(typed)
	})

	it.each([
		['report.pdf', 'document', 'application/pdf', 'report.pdf'],
		['../../etc/passwd', 'document', 'application/pdf', 'etc_passwd'],
		['..\\..\\windows\\system32', 'document', 'application/pdf', 'windows_system32'],
		['.hidden', 'document', 'application/pdf', 'hidden'],
		['a/b\\c:d*e?f"g<h>i|j.txt', 'document', 'text/plain', 'a_b_c_d_e_f_g_h_i_j.txt'],
		['line\nbreak‮gnp.exe', 'document', 'application/pdf', 'line_break_gnp.exe'],
		['zero​width', 'document', 'application/pdf', 'zero_width'],
		['דוח שנתי.pdf', 'document', 'application/pdf', 'דוח שנתי.pdf'],
		['   ', 'document', 'application/pdf', 'document.pdf'],
		['....', 'document', 'application/pdf', 'document.pdf'],
		['???', 'sticker', 'image/webp', 'sticker.webp'],
		[null, 'image', 'image/jpeg', 'image.jpg'],
		[null, 'video', 'video/mp4', 'video.mp4'],
		[null, 'audio', 'application/octet-stream', 'audio.bin'],
		[null, 'document', 'application/vnd.ms-excel', 'document.bin'],
		['x'.repeat(300), 'document', 'application/pdf', 'x'.repeat(100)],
		[`${'x'.repeat(99)}\u{1F600}tail`, 'document', 'application/pdf', `${'x'.repeat(99)}\u{1F600}`], // the 100th character is an emoji of two UTF-16 units
		[`${'x'.repeat(100)}\u{1F600}`, 'document', 'application/pdf', 'x'.repeat(100)],
		['a\uD83Db\uDE00c', 'document', 'application/pdf', 'a_b_c'], // lone surrogates
	])('names %j as %j', (given, kind, mime, expected) => {
		expect(nameOf(given, kind as 'document', mime).replace(/\p{Cs}/gu, '\uFFFD')).toBe(expected) // a lone surrogate is shown as U+FFFD: a lone surrogate in a failure message would crash the pool's reporter instead of failing the test
	})

	it('puts a name in a header as plain ASCII and in RFC 5987 form, with nothing that ends the value', () => {
		expect(dispositionOf('a"b.txt')).toBe('attachment; filename="a_b.txt"; filename*=UTF-8\'\'a%22b.txt')
		expect(dispositionOf("it's (1)*.txt")).toBe("attachment; filename=\"it's (1)*.txt\"; filename*=UTF-8''it%27s%20%281%29%2A.txt")
		expect(dispositionOf('דוח.pdf')).toBe("attachment; filename=\"___.pdf\"; filename*=UTF-8''%D7%93%D7%95%D7%97.pdf")
		expect(dispositionOf('back\\slash')).toBe("attachment; filename=\"back_slash\"; filename*=UTF-8''back%5Cslash")
	})

	it('never makes a header that cannot be written, whatever the sender put in the name', () => {
		for (const given of [`${'x'.repeat(99)}\u{1F600}`, `${'x'.repeat(98)}\u{1F600}\u{1F600}`, '\uD83D', 'a\uDE00', '\u{1F600}'.repeat(150)]) {
			const name = nameOf(given, 'document', 'application/pdf')
			expect(() => dispositionOf(name), JSON.stringify(given)).not.toThrow()
			expect(Array.from(name).length).toBeLessThanOrEqual(100)
		}
	})

	it('answers a file as a download: a stream with no length, and a file that was checked whole with its length and the sender\'s SHA-256', async () => {
		const streamed = bytesResponse({ kind: 'image', mime: 'image/png', name: 'a.png', sha256: null, body: streamOf(new Uint8Array([1])) })
		expect(streamed.headers.get('content-length')).toBeNull()
		expect(streamed.headers.get('wa-sha256')).toBeNull()
		expect(new Uint8Array(await streamed.arrayBuffer())).toEqual(new Uint8Array([1]))
		const whole = bytesResponse({ kind: 'image', mime: 'image/png', name: 'a.png', sha256: 'abc', body: new Uint8Array([1, 2]) })
		expect(whole.headers.get('content-length')).toBe('2')
		expect(whole.headers.get('wa-sha256')).toBe('abc')
	})
})
