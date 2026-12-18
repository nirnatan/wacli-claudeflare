import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { createCipheriv, createHmac } from 'node:crypto'
import { getMediaKeys } from 'baileys'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Account } from '../../src/gateway'
import type { MediaAnswer } from '../../src/media/answer'
import type { MediaError } from '../../src/media/failure'
import { openMedia } from '../../src/media/download'
import { MEDIA_BUFFER_BYTES, MEDIA_MAX_BYTES } from '../../src/media/limits'
import { captureLogs, failure } from '../helpers'
import { bytesOf, CDN, DIRECT_PATH, download, encrypt, seedMedia, serveCdn, sha256 } from './helpers'

afterEach(() => {
	vi.restoreAllMocks()
})

const broken = (blob: Uint8Array): Uint8Array => Uint8Array.from(blob, (byte, i) => (i === blob.length - 1 ? byte ^ 1 : byte)) // the last byte of the MAC
const mediaLines = (lines: ReturnType<typeof captureLogs>) => lines.filter((line) => line.kind === 'media')

let kinds = 0

describe('GET /messages/:message/media, a file small enough to check before any byte goes out', () => {
	it('answers the bytes the phone shows: the same SHA-256 the message carries, as a download that is never cached or rendered', async () => {
		const file = await encrypt(bytesOf(5_000), 'image')
		const keys = await seedMedia('media-small', [{ id: 'A1', file }])
		const requests = serveCdn(() => ({ body: file.blob }))
		const lines = captureLogs()
		const res = await download('media-small', keys.A1!)
		expect(res.status).toBe(200)
		const bytes = new Uint8Array(await res.arrayBuffer())
		expect(await sha256(bytes)).toBe(Buffer.from(file.fileSha256).toString('hex'))
		expect(bytes).toEqual(file.plain)
		expect(Object.fromEntries([...res.headers].filter(([name]) => ['content-type', 'content-length', 'wa-sha256', 'content-disposition', 'cache-control', 'x-content-type-options', 'content-security-policy'].includes(name)))).toEqual({
			'content-type': 'image/jpeg',
			'content-length': '5000',
			'wa-sha256': Buffer.from(file.fileSha256).toString('base64'), // what the sender stated, for the CLI to check its saved file against
			'content-disposition': 'attachment; filename="image.jpg"; filename*=UTF-8\'\'image.jpg', // an image has no file name of its own
			'cache-control': 'private, no-store',
			'x-content-type-options': 'nosniff',
			'content-security-policy': "default-src 'none'; sandbox",
		})
		expect(requests).toEqual([{ url: `${CDN}${DIRECT_PATH}`, headers: { origin: 'https://web.whatsapp.com' }, redirect: 'manual' }]) // one subrequest, to WhatsApp's host, with no redirect followed
		expect(mediaLines(lines)).toEqual([{ kind: 'media', account: 'media-small', mediaKind: 'image', bytes: 5_000, durationMs: expect.any(Number), outcome: 'ok' }])
	})

	it('carries the query of the direct path to the CDN, as Baileys does', async () => {
		const file = await encrypt(bytesOf(100), 'image')
		const keys = await seedMedia('media-query', [{ id: 'A1', file, directPath: `${DIRECT_PATH}?ccb=11-4&oh=01_abc&oe=64F` }])
		const requests = serveCdn(() => ({ body: file.blob }))
		expect((await download('media-query', keys.A1!)).status).toBe(200)
		expect(requests.map((request) => request.url)).toEqual([`${CDN}${DIRECT_PATH}?ccb=11-4&oh=01_abc&oe=64F`])
	})

	it.each([
		['a voice note', 'audioMessage', 'audio', 'audio/ogg; codecs=opus', undefined, 'audio/ogg', 'attachment; filename="audio.ogg"; filename*=UTF-8\'\'audio.ogg'],
		['a sticker', 'stickerMessage', 'sticker', 'image/webp', undefined, 'image/webp', 'attachment; filename="sticker.webp"; filename*=UTF-8\'\'sticker.webp'],
		['a document', 'documentMessage', 'document', 'application/pdf', 'report.pdf', 'application/pdf', 'attachment; filename="report.pdf"; filename*=UTF-8\'\'report.pdf'],
		['a document named with a path, a quote and Hebrew', 'documentMessage', 'document', 'application/pdf', 'דו"ח/../../etc.pdf', 'application/pdf', "attachment; filename=\"_____.._.._etc.pdf\"; filename*=UTF-8''%D7%93%D7%95_%D7%97_.._.._etc.pdf"],
	] as const)('downloads %s, with the key of its kind', async (_what, block, type, mime, fileName, served, disposition) => {
		const account = `media-kind-${kinds++}` // the name of an account is lowercase letters, digits and hyphens
		const file = await encrypt(bytesOf(300, 2), type)
		const keys = await seedMedia(account, [{ id: 'K1', block, file, mime, fileName }])
		serveCdn(() => ({ body: file.blob }))
		const res = await download(account, keys.K1!)
		expect(res.status).toBe(200)
		expect(res.headers.get('content-type')).toBe(served)
		expect(res.headers.get('content-disposition')).toBe(disposition)
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(file.plain)
	})

	it('is a clean 502 before any byte when the MAC is wrong, and writes the failure as the `media` line', async () => {
		const file = await encrypt(bytesOf(5_000), 'image')
		const keys = await seedMedia('media-badmac', [{ id: 'A1', file }])
		serveCdn(() => ({ body: broken(file.blob) }))
		const lines = captureLogs()
		const res = await download('media-badmac', keys.A1!)
		expect(res.status).toBe(502)
		expect(await res.json()).toEqual(failure('upstream', 'the file WhatsApp sent did not pass its integrity check, so it was not returned'))
		expect(mediaLines(lines)).toEqual([{ kind: 'media', account: 'media-badmac', mediaKind: 'image', bytes: 0, durationMs: expect.any(Number), outcome: 'error', error: { code: 'media_mac', message: 'the file did not pass its integrity check' } }])
		expect(lines.methods[lines.findIndex((line) => line.kind === 'media')]).toBe('error')
	})

	it('refuses a file whose bytes were changed in the middle, a ciphertext that is cut short, and a MAC that is missing', async () => {
		const file = await encrypt(bytesOf(3_000), 'image')
		const keys = await seedMedia('media-tamper', [{ id: 'A1', file }])
		const flipped = Uint8Array.from(file.blob, (byte, i) => (i === 100 ? byte ^ 0x80 : byte))
		for (const body of [flipped, file.blob.slice(0, file.blob.length - 16), file.blob.slice(0, 7), new Uint8Array(0)]) {
			vi.restoreAllMocks()
			serveCdn(() => ({ body }))
			expect((await download('media-tamper', keys.A1!)).status, `${body.length} bytes`).toBe(502)
		}
	})

	it('refuses the ciphertext of a file whose padding is wrong, even with a MAC that matches', async () => {
		const mediaKey = new Uint8Array(32).fill(9)
		const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, 'image')
		const cipher = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff) // two blocks that decrypt to no valid padding
		const mac = createHmac('sha256', macKey!).update(iv).update(cipher).digest().subarray(0, 10)
		expect(() => createCipheriv('aes-256-cbc', cipherKey, iv)).not.toThrow()
		const blob = new Uint8Array([...cipher, ...mac])
		const keys = await seedMedia('media-padding', [{ id: 'A1', file: { plain: new Uint8Array(0), mediaKey, blob, fileSha256: new Uint8Array(32) }, fileLength: 16 }])
		serveCdn(() => ({ body: blob }))
		expect((await download('media-padding', keys.A1!)).status).toBe(502)
	})
})

describe('GET /messages/:message/media, a file that streams', () => {
	const big = bytesOf(MEDIA_BUFFER_BYTES + 400_000)

	it('sends the same bytes, with no Content-Length, and writes one line with the byte count', async () => {
		const file = await encrypt(big, 'video')
		const keys = await seedMedia('media-stream', [{ id: 'V1', block: 'videoMessage', file, mime: 'video/mp4', fileName: 'clip.mp4' }])
		serveCdn(() => ({ body: file.blob }))
		const lines = captureLogs()
		const res = await download('media-stream', keys.V1!)
		expect(res.status).toBe(200)
		expect(res.headers.get('content-length')).toBeNull()
		expect(res.headers.get('content-type')).toBe('video/mp4')
		expect(await sha256(new Uint8Array(await res.arrayBuffer()))).toBe(Buffer.from(file.fileSha256).toString('hex'))
		expect(mediaLines(lines)).toEqual([{ kind: 'media', account: 'media-stream', mediaKind: 'video', bytes: big.length, durationMs: expect.any(Number), outcome: 'ok' }])
	})

	it('streams a file whose size the sender did not state', async () => {
		const file = await encrypt(bytesOf(2_000), 'image')
		const keys = await seedMedia('media-unstated', [{ id: 'A1', file, fileLength: null }])
		serveCdn(() => ({ body: file.blob }))
		const res = await download('media-unstated', keys.A1!)
		expect(res.headers.get('content-length')).toBeNull()
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(file.plain)
	})

	it('aborts the stream at its end when the MAC is wrong, after the bytes before it, and writes `media_mac`', async () => {
		const file = await encrypt(big, 'video')
		const keys = await seedMedia('media-streambad', [{ id: 'V1', block: 'videoMessage', file, mime: 'video/mp4' }])
		serveCdn(() => ({ body: broken(file.blob) }))
		const lines = captureLogs()
		const res = await download('media-streambad', keys.V1!)
		expect(res.status).toBe(200) // the headers went out before the end could be checked: this is the cost of a stream
		await expect(res.arrayBuffer()).rejects.toThrow(/./)
		await vi.waitFor(() => expect(mediaLines(lines)).toHaveLength(1))
		expect(mediaLines(lines)[0]).toMatchObject({ outcome: 'error', error: { code: 'media_mac' }, mediaKind: 'video' })
		expect(mediaLines(lines)[0]!.bytes).toBeGreaterThan(0)
		expect(lines.methods[lines.findIndex((line) => line.kind === 'media')]).toBe('error')
	})

	it('is cut when the CDN sends more than the service downloads, whatever the sender said', async () => {
		const file = await encrypt(bytesOf(100_000), 'video')
		const keys = await seedMedia('media-liar', [{ id: 'V1', block: 'videoMessage', file, fileLength: null }])
		const body = new Uint8Array(MEDIA_MAX_BYTES + 1_024) // more than the limit, in one answer
		serveCdn(() => ({ body, headers: { 'content-length': '' } }))
		const lines = captureLogs()
		// read inside the object: the stream's error crossing RPC is proved once, by the bad MAC above, and each one prints an uncaught-exception line from workerd
		const failed = await runInDurableObject(env.ACCOUNT.getByName('media-liar'), async (instance: Account) => {
			const result = await instance.execute('media.get', { message: keys.V1! }, { scopes: ['sync'], keyId: null })
			return result.ok ? new Response((result.value as MediaAnswer).body).arrayBuffer().then(() => undefined, (error: MediaError) => error.code) : 'refused'
		})
		expect(failed).toBe('too_large')
		await vi.waitFor(() => expect(mediaLines(lines)).toHaveLength(1))
		expect(mediaLines(lines)[0]).toMatchObject({ outcome: 'error', error: { code: 'too_large' } })
	})

	it('writes `aborted` when the reader goes away before the end', async () => {
		const file = await encrypt(big, 'video')
		const keys = await seedMedia('media-aborted', [{ id: 'V1', block: 'videoMessage', file }])
		serveCdn(() => ({ body: file.blob }))
		const lines = captureLogs()
		const res = await download('media-aborted', keys.V1!)
		await res.body!.cancel()
		await vi.waitFor(() => expect(mediaLines(lines)).toHaveLength(1))
		expect(mediaLines(lines)[0]).toMatchObject({ outcome: 'error', error: { code: 'aborted' } })
		expect(lines.methods[lines.findIndex((line) => line.kind === 'media')]).toBe('warn') // a client that left is not an outage
	})
})

describe('a message that has no file, and a file that cannot be had', () => {
	/** What a download of this message answered, as the status and the service's error. */
	const refused = async (account: string, id: string) => {
		const res = await download(account, id)
		const { error } = await res.json<{ error: { code: string; message: string } }>()
		return { status: res.status, ...error }
	}
	const NO_FILE = { status: 404, code: 'not_found', message: 'this message has no file: take the id of a message whose media is listed' }
	const NO_MESSAGE = { status: 404, code: 'not_found', message: 'there is no such message: take the id from a message list, a search result or the inbox' }
	const TOO_LARGE = { status: 400, code: 'params', message: 'this file is larger than the service downloads' }

	it('is not_found for a text message, a message that is not stored, and a message id that is not one', async () => {
		const keys = await seedMedia('media-none', [{ id: 'T1', content: { conversation: 'just words' } }, { id: 'A1', file: await encrypt(bytesOf(10), 'image'), noMediaKey: true }])
		const requests = serveCdn(() => ({ body: new Uint8Array(1) }))
		expect(await refused('media-none', keys.T1!)).toEqual(NO_FILE)
		expect(await refused('media-none', keys.A1!)).toEqual(NO_FILE) // a block with no key cannot be decrypted
		expect(await refused('media-none', 'msg_zzzzzzz')).toEqual(NO_MESSAGE)
		expect(await refused('media-none', 'msg_SECRET1')).toEqual(NO_MESSAGE)
		expect(requests).toEqual([])
	})

	it('is not_found when WhatsApp answers 404 or 410, and upstream for any other refusal, an answer with no body, and a network failure', async () => {
		const file = await encrypt(bytesOf(300), 'image')
		const keys = await seedMedia('media-cdn', [{ id: 'A1', file }])
		for (const [served, status, code, text] of [
			[{ status: 404 }, 404, 'not_found', 'WhatsApp no longer has this file'],
			[{ status: 410 }, 404, 'not_found', 'WhatsApp no longer has this file'],
			[{ status: 403 }, 502, 'upstream', 'WhatsApp could not send this file'],
			[{ status: 503, body: new Uint8Array(3) }, 502, 'upstream', 'WhatsApp could not send this file'],
			[{ status: 200 }, 502, 'upstream', 'WhatsApp could not send this file'],
			[{ status: 302, headers: { location: 'https://elsewhere.example/x' } }, 502, 'upstream', 'WhatsApp could not send this file'],
			[{ fail: new TypeError('Network connection lost') }, 502, 'upstream', 'WhatsApp could not send this file'],
		] as const) {
			vi.restoreAllMocks()
			serveCdn(() => served)
			expect(await refused('media-cdn', keys.A1!)).toEqual({ status, code, message: text })
		}
	})

	it('writes the media line of a refusal with fixed words and no byte', async () => {
		const file = await encrypt(bytesOf(300), 'image')
		const keys = await seedMedia('media-gone', [{ id: 'A1', file }])
		serveCdn(() => ({ status: 410 }))
		const lines = captureLogs()
		await download('media-gone', keys.A1!)
		expect(mediaLines(lines)).toEqual([{ kind: 'media', account: 'media-gone', mediaKind: 'image', bytes: 0, durationMs: expect.any(Number), outcome: 'error', error: { code: 'not_found', message: 'WhatsApp no longer has the file' } }])
		expect(lines.methods[lines.findIndex((line) => line.kind === 'media')]).toBe('warn')
	})

	it('refuses a file the sender says is over the cap before it fetches a byte, and one the CDN announces as over it', async () => {
		const file = await encrypt(bytesOf(300), 'video')
		const keys = await seedMedia('media-cap', [
			{ id: 'V1', block: 'videoMessage', file, fileLength: MEDIA_MAX_BYTES + 1 },
			{ id: 'V2', block: 'videoMessage', file, fileLength: null },
			{ id: 'V3', block: 'videoMessage', file, fileLength: MEDIA_MAX_BYTES },
		])
		const requests = serveCdn(() => ({ body: file.blob, headers: { 'content-length': String(MEDIA_MAX_BYTES + 1_000) } }))
		expect(await refused('media-cap', keys.V1!)).toEqual(TOO_LARGE)
		expect(requests).toEqual([])
		expect(await refused('media-cap', keys.V2!)).toEqual(TOO_LARGE) // the CDN's Content-Length says so
		expect(await refused('media-cap', keys.V3!)).toEqual(TOO_LARGE)
		expect(requests).toHaveLength(2)
	})

	it('refuses a small file whose bytes run past what its size allowed', async () => {
		const file = await encrypt(bytesOf(300), 'image')
		const keys = await seedMedia('media-lie', [{ id: 'A1', file, fileLength: 300 }])
		serveCdn(() => ({ body: new Uint8Array(MEDIA_BUFFER_BYTES + 5_000), headers: { 'content-length': '' } }))
		expect(await refused('media-lie', keys.A1!)).toEqual(TOO_LARGE)
	})
})

let hosts = 0

describe('where the file is fetched from', () => {
	const fetched = async (account: string, seed: { url?: string | null; directPath?: string | null }) => {
		const file = await encrypt(bytesOf(200), 'image')
		const keys = await seedMedia(account, [{ id: 'A1', file, ...seed }])
		const requests = serveCdn(() => ({ body: file.blob }))
		const res = await download(account, keys.A1!)
		return { res, requests }
	}

	it.each([
		['a message with no address at all', { url: null, directPath: null }],
		['a host that is not WhatsApp\'s', { url: 'https://evil.example/x', directPath: null }],
		['WhatsApp\'s name as a prefix of another host', { url: 'https://mmg.whatsapp.net.evil.example/x', directPath: null }],
		['http', { url: 'http://mmg.whatsapp.net/x', directPath: null }],
		['credentials in the address', { url: 'https://user:pw@mmg.whatsapp.net/x', directPath: null }],
		['a port', { url: 'https://mmg.whatsapp.net:8443/x', directPath: null }],
		['a path that turns the host into credentials', { url: `${CDN}/x`, directPath: '@evil.example/x' }],
		['a path that continues the host name', { url: `${CDN}/x`, directPath: '.evil.example/x' }],
		['an address that is not one', { url: 'not a url', directPath: null }],
	])('is not fetched for %s', async (_name, seed) => {
		const { res, requests } = await fetched(`media-host-refused-${hosts++}`, seed)
		expect(res.status).toBe(404)
		expect(requests).toEqual([])
	})

	it('keeps to WhatsApp\'s hosts: a direct path is read on the host of a WhatsApp url, and on the default host beside any other', async () => {
		expect((await fetched('media-host-a', { url: 'https://media-ams4-1.cdn.whatsapp.net/v/x', directPath: '/v/path' })).requests.map((request) => request.url)).toEqual(['https://media-ams4-1.cdn.whatsapp.net/v/path'])
		vi.restoreAllMocks()
		expect((await fetched('media-host-b', { url: 'https://evil.example/v/x', directPath: '/v/path' })).requests.map((request) => request.url)).toEqual([`${CDN}/v/path`])
		vi.restoreAllMocks()
		expect((await fetched('media-host-c', { url: null, directPath: '/v/only' })).requests.map((request) => request.url)).toEqual([`${CDN}/v/only`])
		vi.restoreAllMocks()
		expect((await fetched('media-host-d', { url: `${CDN}/v/whole?x=1`, directPath: null })).requests.map((request) => request.url)).toEqual([`${CDN}/v/whole?x=1`])
		vi.restoreAllMocks()
		expect((await fetched('media-host-e', { url: `${CDN}/x`, directPath: '//evil.example/x' })).requests.map((request) => request.url)).toEqual([`${CDN}//evil.example/x`]) // still WhatsApp's host: the path is only a path
	})
})

describe('what the command costs', () => {
	const run = (account: string, key: string, scopes: string[] = ['sync']) =>
		runInDurableObject(env.ACCOUNT.getByName(account), async (instance: Account) => {
			await instance.ready
			const before = { ...instance.sql.counts }
			const result = await instance.execute('media.get', { message: key }, { scopes, keyId: null } as never)
			if (result.ok) await new Response((result.value as MediaAnswer).body).arrayBuffer()
			return { result, read: instance.sql.counts.read - before.read, written: instance.sql.counts.written - before.written }
		})

	it('reads the message and its raw, writes no row, and makes one request to WhatsApp', async () => {
		const file = await encrypt(bytesOf(4_000), 'image')
		const keys = await seedMedia('media-rows', [{ id: 'A1', file }])
		const requests = serveCdn(() => ({ body: file.blob }))
		await run('media-rows', keys.A1!) // the first command of an object may set its alarm
		requests.length = 0
		const { result, read, written } = await run('media-rows', keys.A1!)
		expect(result.ok).toBe(true)
		expect(written).toBe(0)
		expect(read).toBe(2) // one row for the message's columns, one for its raw
		expect(requests).toHaveLength(1)
	})

	it('needs the sync scope, so a key that can only read cannot download', async () => {
		const file = await encrypt(bytesOf(100), 'image')
		const keys = await seedMedia('media-scope', [{ id: 'A1', file }])
		const requests = serveCdn(() => ({ body: file.blob }))
		const { result } = await run('media-scope', keys.A1!, ['read'])
		expect(result).toMatchObject({ ok: false, code: 'forbidden', error: 'this token cannot sync' })
		expect(requests).toEqual([])
	})
})

describe('a connection that breaks', () => {
	const breaksAfter = (blob: Uint8Array) => {
		let sent = false
		return new Response(
			new ReadableStream({
				pull: (controller) => {
					if (sent) controller.error(new TypeError('Network connection lost'))
					else controller.enqueue(blob.slice(0, 20))
					sent = true
				},
			}),
		)
	}

	it('is a 502 for a small file, and an aborted stream for a large one, both as upstream', async () => {
		const small = await encrypt(bytesOf(300), 'image')
		const large = await encrypt(bytesOf(MEDIA_BUFFER_BYTES + 100), 'video')
		const keys = await seedMedia('media-broken', [{ id: 'A1', file: small }, { id: 'V1', block: 'videoMessage', file: large }])
		vi.spyOn(globalThis, 'fetch').mockImplementation(async () => breaksAfter(small.blob))
		const lines = captureLogs()
		const res = await download('media-broken', keys.A1!)
		expect(res.status).toBe(502)
		expect(await res.json()).toEqual(failure('upstream', 'WhatsApp could not send this file'))
		const streamed = await download('media-broken', keys.V1!)
		await expect(streamed.arrayBuffer()).rejects.toThrow(/./)
		await vi.waitFor(() => expect(mediaLines(lines)).toHaveLength(2))
		expect(mediaLines(lines).map((line) => line.error)).toEqual([{ code: 'upstream', message: 'WhatsApp could not send the file' }, { code: 'upstream', message: 'WhatsApp could not send the file' }])
	})
})

describe('the time limit', () => {
	const partOf = async (type: 'image' | 'video' = 'image') => {
		const file = await encrypt(bytesOf(300), type)
		return { file, part: { type, mediaKey: file.mediaKey, location: new URL(`${CDN}${DIRECT_PATH}`), size: 300, mime: 'image/jpeg', fileName: null, sha256: null } }
	}
	/** An answer that follows the request's signal, as a real fetch does: it rejects, or its body errors, when the request is aborted. */
	const aborted = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))
	const stopsAfter = (blob: Uint8Array, signal: AbortSignal) => {
		let sent = false
		return new Response(
			new ReadableStream({
				pull: (controller) =>
					sent
						? aborted(signal)
						: (() => {
								sent = true
								controller.enqueue(blob.slice(0, 20))
							})(),
			}),
		)
	}

	it('is `timeout`, once, when WhatsApp does not answer in time', async () => {
		const { part } = await partOf()
		vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => aborted(init?.signal as AbortSignal))
		const ends: unknown[][] = []
		await expect(openMedia(part, 1_000, 30, (...end) => ends.push(end))).rejects.toMatchObject({ code: 'timeout' })
		expect(ends).toEqual([[0, 'timeout']])
	})

	it('is `timeout` when the file stops coming, for a reader and for a stream nobody reads, with the timer cleared', async () => {
		const { part, file } = await partOf('video')
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => stopsAfter(file.blob, init?.signal as AbortSignal))
		const ends: unknown[][] = []
		const reading = await openMedia(part, 1_000, 30, (...end) => ends.push(end))
		await expect(new Response(reading).arrayBuffer()).rejects.toMatchObject({ code: 'timeout' })
		expect(ends).toEqual([[expect.any(Number), 'timeout']])
		ends.length = 0
		await openMedia(part, 1_000, 30, (...end) => ends.push(end)) // never read
		await vi.waitFor(() => expect(ends).toEqual([[0, 'timeout']]))
	})

	it('keeps no timer after a download ends or is refused', async () => {
		const { part, file } = await partOf()
		vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(file.blob as BodyInit))
		const timers = vi.spyOn(globalThis, 'clearTimeout')
		await new Response(await openMedia(part, 1_000, 60_000, () => {})).arrayBuffer()
		await expect(openMedia({ ...part, location: null }, 1_000, 60_000, () => {})).rejects.toMatchObject({ code: 'not_found' })
		expect(timers).toHaveBeenCalledTimes(2)
	})
})

describe('the Wa-Sha256 header', () => {
	it('is the hash the sender stated, for a file checked whole and for a streamed one, and absent when none was stated', async () => {
		const small = await encrypt(bytesOf(2_000), 'image')
		const large = await encrypt(bytesOf(MEDIA_BUFFER_BYTES + 100), 'video')
		const keys = await seedMedia('media-sha', [{ id: 'A1', file: small }, { id: 'V1', block: 'videoMessage', file: large }, { id: 'A2', file: { ...small, fileSha256: new Uint8Array(0) } }])
		for (const [id, file, expected] of [['A1', small, Buffer.from(small.fileSha256).toString('base64')], ['V1', large, Buffer.from(large.fileSha256).toString('base64')], ['A2', small, null]] as const) {
			vi.restoreAllMocks()
			serveCdn(() => ({ body: file.blob }))
			const res = await download('media-sha', keys[id]!)
			expect(res.headers.get('wa-sha256'), id).toBe(expected)
			await res.arrayBuffer()
		}
	})
})

describe('how many downloads one object holds open', () => {
	const open = (account: string, body: (execute: (key: string) => ReturnType<Account['execute']>) => Promise<void>) =>
		runInDurableObject(env.ACCOUNT.getByName(account), async (instance: Account) => {
			await instance.ready
			await body((key) => instance.execute('media.get', { message: key }, { scopes: ['sync'], keyId: null }))
		})

	it('refuses a fifth with `budget` and a time to wait, and takes one again once a download ended', async () => {
		const file = await encrypt(bytesOf(MEDIA_BUFFER_BYTES + 100), 'video')
		const keys = await seedMedia('media-slots', Array.from({ length: 6 }, (_, i) => ({ id: `V${i}`, block: 'videoMessage' as const, file })))
		serveCdn(() => ({ body: file.blob }))
		await open('media-slots', async (execute) => {
			const four = await Promise.all([0, 1, 2, 3].map((i) => execute(keys[`V${i}`]!)))
			expect(four.every((result) => result.ok)).toBe(true) // four streams, none read yet
			expect(await execute(keys.V4!)).toMatchObject({ ok: false, code: 'budget', retryAfterSeconds: 5, error: 'too many files are downloading at once: try again in a few seconds' })
			const [first] = four
			await ((first as { value: MediaAnswer }).value.body as ReadableStream).cancel() // its reader went away
			expect((await execute(keys.V5!)).ok).toBe(true)
			expect(await execute(keys.V4!)).toMatchObject({ ok: false, code: 'budget' }) // that was the fourth again
		})
	})

	it('counts a file that is checked whole until it has been read, and gives the place back when a download is refused', async () => {
		const file = await encrypt(bytesOf(300), 'image')
		const keys = await seedMedia('media-slots-refused', [{ id: 'A1', file }])
		await open('media-slots-refused', async (execute) => {
			serveCdn(() => ({ status: 410 }))
			for (let i = 0; i < 10; i++) expect(await execute(keys.A1!)).toMatchObject({ ok: false, code: 'not_found' })
			vi.restoreAllMocks()
			serveCdn(() => ({ body: file.blob }))
			for (let i = 0; i < 10; i++) expect((await execute(keys.A1!)).ok).toBe(true) // each was read whole inside the command, so none stays open
		})
	})
})

describe('what the log lines carry', () => {
	it('is no name, address, key or number, whether the download worked or not', async () => {
		const file = await encrypt(bytesOf(2_000), 'document')
		const keys = await seedMedia('media-private', [{ id: 'D1', block: 'documentMessage', file, mime: 'application/pdf', fileName: 'secret-plans-for-Zq9d.pdf', directPath: '/v/t62/PathToken-Zq9d?oh=SecretOh', url: null }])
		const lines: ReturnType<typeof captureLogs> = Object.assign([], { methods: [] })
		for (const served of [{ body: file.blob }, { body: broken(file.blob) }, { status: 410 }, { status: 500 }, { fail: new TypeError('connect to mmg.whatsapp.net failed') }]) {
			vi.restoreAllMocks()
			serveCdn(() => served)
			const attempt = captureLogs()
			await (await download('media-private', keys.D1!)).arrayBuffer()
			lines.push(...attempt)
		}
		const written = JSON.stringify(lines)
		expect(mediaLines(lines)).toHaveLength(5)
		for (const secret of ['secret-plans', 'Zq9d', 'PathToken', 'SecretOh', 'mmg.whatsapp.net', 'whatsapp.net', Buffer.from(file.mediaKey).toString('base64'), Buffer.from(file.mediaKey).toString('hex'), '15550001111', 'application/pdf'])
			expect(written, secret).not.toContain(secret)
	})
})
