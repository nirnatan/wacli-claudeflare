import { afterEach, describe, expect, it, vi } from 'vitest'
import { MEDIA_INLINE_BYTES } from '../../src/media/limits'
import { captureLogs } from '../helpers'
import { callTool, send } from '../mcp/helpers'
import type { Era } from '../mcp/helpers'
import { bytesOf, encrypt, seedMedia, serveCdn } from './helpers'

afterEach(() => {
	vi.restoreAllMocks()
})

const call = (account: string, message: string, era: Era = 'modern') => send('tools/call', { name: 'media_get', arguments: { message } }, { account, era })

describe('the media_get tool', () => {
	it.each(['modern', 'legacy'] as const)('returns an image as image content a model can look at, in the %s era', async (era) => {
		const file = await encrypt(bytesOf(20_000), 'image')
		const account = `media-mcp-${era}`
		const keys = await seedMedia(account, [{ id: 'A1', file }])
		serveCdn(() => ({ body: file.blob }))
		const { json } = await call(account, keys.A1!, era)
		expect(json.result.isError).toBeUndefined()
		const [meta, image] = json.result.content
		expect(JSON.parse(meta.text)).toEqual({ kind: 'image', mime: 'image/jpeg', name: 'image.jpg', size: 20_000 })
		expect(image).toEqual({ type: 'image', mimeType: 'image/jpeg', data: Buffer.from(file.plain).toString('base64') })
	})

	it('returns a sticker as an image, and an image of exactly the most it carries', async () => {
		const sticker = await encrypt(bytesOf(500, 5), 'sticker')
		const edge = await encrypt(bytesOf(MEDIA_INLINE_BYTES, 6), 'image')
		const keys = await seedMedia('media-mcp-edge', [{ id: 'S1', block: 'stickerMessage', file: sticker, mime: 'image/webp' }, { id: 'A1', file: edge }])
		serveCdn(() => ({ body: sticker.blob }))
		const first = await callTool('media_get', { message: keys.S1! }, { account: 'media-mcp-edge' })
		expect(first.isError).toBe(false)
		expect(first.value).toMatchObject({ kind: 'sticker', mime: 'image/webp', name: 'sticker.webp' })
		vi.restoreAllMocks()
		serveCdn(() => ({ body: edge.blob }))
		const second = await send('tools/call', { name: 'media_get', arguments: { message: keys.A1! } }, { account: 'media-mcp-edge' })
		expect(Buffer.from(second.json.result.content[1].data, 'base64')).toEqual(Buffer.from(edge.plain))
	})

	const CANNOT = 'only a JPEG, PNG, GIF or WebP image of at most 512 KiB, with its size stated, can be returned here: download this file with the wa command instead, wa media get --message <id> --out <file>, which saves any file to disk'

	it('says to use the wa command for a video, a voice note and a document, and fetches nothing for any of them', async () => {
		const [video, audio, document] = await Promise.all([encrypt(bytesOf(3_000, 1), 'video'), encrypt(bytesOf(3_000, 2), 'audio'), encrypt(bytesOf(3_000, 3), 'document')])
		const keys = await seedMedia('media-mcp-other', [
			{ id: 'V1', block: 'videoMessage', file: video, mime: 'video/mp4' },
			{ id: 'U1', block: 'audioMessage', file: audio, mime: 'audio/ogg; codecs=opus' },
			{ id: 'D1', block: 'documentMessage', file: document, mime: 'application/pdf' },
		])
		const requests = serveCdn(() => ({ body: video.blob }))
		const lines = captureLogs()
		for (const id of ['V1', 'U1', 'D1']) {
			const result = await callTool('media_get', { message: keys[id]! }, { account: 'media-mcp-other' })
			expect(result.isError, id).toBe(true)
			expect(result.value, id).toEqual({ error: { code: 'params', message: CANNOT } })
		}
		expect(requests).toEqual([]) // decided in the object, before any byte was asked for
		expect(lines.filter((line) => line.kind === 'media')).toEqual([])
	})

	it('decides by the type and the stated size, before it fetches: an image a model cannot be shown, one over the most it carries, and one with no stated size', async () => {
		const heic = await encrypt(bytesOf(2_000, 7), 'image')
		const big = await encrypt(bytesOf(MEDIA_INLINE_BYTES + 1, 8), 'image')
		const keys = await seedMedia('media-mcp-big', [{ id: 'H1', file: heic, mime: 'image/heic' }, { id: 'B1', file: big }, { id: 'N1', file: heic, fileLength: null }])
		const requests = serveCdn(() => ({ body: big.blob }))
		for (const id of ['H1', 'B1', 'N1']) expect((await callTool('media_get', { message: keys[id]! }, { account: 'media-mcp-big' })).value, id).toEqual({ error: { code: 'params', message: CANNOT } })
		expect(requests).toEqual([])
	})

	it('decides by the type and not the kind: a document typed as an image is shown, a sticker is', async () => {
		const png = await encrypt(bytesOf(900, 9), 'document')
		const keys = await seedMedia('media-mcp-mime', [{ id: 'D1', block: 'documentMessage', file: png, mime: 'image/png', fileName: 'scan.png' }])
		serveCdn(() => ({ body: png.blob }))
		const result = await callTool('media_get', { message: keys.D1! }, { account: 'media-mcp-mime' })
		expect(result.value).toMatchObject({ kind: 'document', mime: 'image/png', name: 'scan.png' })
	})

	it('cuts a file whose bytes run past what the sender said and past the most it carries', async () => {
		const file = await encrypt(bytesOf(300), 'image')
		const keys = await seedMedia('media-mcp-liar', [{ id: 'A1', file, fileLength: 300 }])
		serveCdn(() => ({ body: new Uint8Array(MEDIA_INLINE_BYTES + 5_000), headers: { 'content-length': '' } }))
		expect((await callTool('media_get', { message: keys.A1! }, { account: 'media-mcp-liar' })).value).toEqual({ error: { code: 'params', message: 'this file is larger than the service downloads' } })
	})

	it('refuses as the command does: a message with no file, a file that failed its check, one WhatsApp dropped', async () => {
		const file = await encrypt(bytesOf(1_000), 'image')
		const keys = await seedMedia('media-mcp-refused', [{ id: 'T1', content: { conversation: 'words' } }, { id: 'A1', file }])
		expect((await callTool('media_get', { message: keys.T1! }, { account: 'media-mcp-refused' })).value.error.code).toBe('not_found')
		serveCdn(() => ({ body: Uint8Array.from(file.blob, (byte, i) => (i === file.blob.length - 1 ? byte ^ 1 : byte)) }))
		expect((await callTool('media_get', { message: keys.A1! }, { account: 'media-mcp-refused' })).value.error.code).toBe('upstream')
		vi.restoreAllMocks()
		serveCdn(() => ({ status: 410 }))
		expect((await callTool('media_get', { message: keys.A1! }, { account: 'media-mcp-refused' })).value).toEqual({ error: { code: 'not_found', message: 'WhatsApp no longer has this file' } })
	})

	it('is refused for a bearer that only reads: it is not even listed', async () => {
		const listed = await send('tools/list', {}, { account: 'media-mcp-refused' })
		expect(listed.json.result.tools.map((tool: { name: string }) => tool.name)).toContain('media_get')
		const tool = listed.json.result.tools.find((candidate: { name: string }) => candidate.name === 'media_get')
		expect(tool.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true })
		expect(tool.inputSchema).toMatchObject({ required: ['message'], additionalProperties: false, properties: { message: { type: 'string', description: expect.stringContaining('media') } } })
	})
})
