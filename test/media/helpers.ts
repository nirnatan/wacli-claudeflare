import { env } from 'cloudflare:workers'
import { abortAllDurableObjects, runInDurableObject } from 'cloudflare:test'
import { readFile } from 'node:fs/promises'
import { encryptedStream } from 'baileys'
import type { proto } from 'baileys'
import { vi } from 'vitest'
import { Sql } from '../../src/db/sql'
import { encodeRaw } from '../../src/ingest/content'
import type { MediaType } from '../../src/media/part'
import { ensureChat } from '../../src/store/chats'
import { messageKey } from '../../src/store/ids'
import { insertMessage } from '../../src/store/messages'
import type { EpochMs, MessageKind } from '../../src/store/types'
import { ANN, message } from '../fixtures/events'
import { api, asAgent, seedPaired } from '../helpers'

export const CDN = 'https://mmg.whatsapp.net'
export const DIRECT_PATH = '/v/t62.7118-24/file-under-test'

/** A file as WhatsApp's CDN holds it, made by Baileys' own upload helper (`encryptedStream`): the ciphertext with the 10-byte MAC at its end, and the key and hashes the message carries. */
export interface Encrypted {
	plain: Uint8Array
	mediaKey: Uint8Array
	blob: Uint8Array
	fileSha256: Uint8Array
}

export async function encrypt(plain: Uint8Array, type: MediaType): Promise<Encrypted> {
	const done = await encryptedStream(Buffer.from(plain), type)
	return { plain, mediaKey: done.mediaKey, blob: new Uint8Array(await readFile(done.encFilePath)), fileSha256: done.fileSha256 }
}

/** Known bytes of a given length that do not repeat, so a dropped or reordered chunk shows. */
export const bytesOf = (length: number, seed = 1): Uint8Array => Uint8Array.from({ length }, (_, i) => (i * 31 + (i >> 8) * 7 + seed) & 0xff)

export const sha256 = async (bytes: Uint8Array): Promise<string> => Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex')

type Block = 'imageMessage' | 'videoMessage' | 'audioMessage' | 'documentMessage' | 'stickerMessage'
const KIND: Record<Block, MessageKind> = { imageMessage: 'image', videoMessage: 'video', audioMessage: 'audio', documentMessage: 'document', stickerMessage: 'sticker' }

export interface Seed {
	id: string
	block?: Block
	file?: Encrypted
	mime?: string
	fileName?: string
	fileLength?: number | null // what the sender says; the file's own length when left out
	url?: string | null
	directPath?: string | null
	noMediaKey?: true
	content?: proto.IMessage // a message of its own, instead of the media block
}

/** Messages with a media block written to the store the way ingest writes them (`raw` through `encodeRaw`); the keys of their ids. */
export async function seedMedia(account: string, seeds: readonly Seed[]): Promise<Record<string, string>> {
	await seedPaired(account)
	const keys = await runInDurableObject(env.ACCOUNT.getByName(account), (_instance, state) => {
		const sql = new Sql(state.storage)
		const chat = ensureChat(sql, [ANN], 1).row.id
		return Object.fromEntries(
			seeds.map((seed, index): [string, string] => {
				const block: Block = seed.block ?? 'imageMessage'
				const content: proto.IMessage = seed.content ?? {
					[block]: {
						mediaKey: seed.noMediaKey ? null : seed.file?.mediaKey,
						directPath: seed.directPath === undefined ? DIRECT_PATH : seed.directPath,
						url: seed.url === undefined ? `${CDN}${DIRECT_PATH}?ccb=1` : seed.url,
						mimetype: seed.mime ?? 'image/jpeg',
						fileLength: seed.fileLength === undefined ? seed.file?.plain.length : (seed.fileLength ?? undefined),
						fileSha256: seed.file?.fileSha256,
						fileName: seed.fileName,
						jpegThumbnail: new Uint8Array([1, 2, 3]),
					},
				}
				const info = message({ id: seed.id, message: content, at: index })
				const stored = insertMessage(sql, { chatId: chat, waId: seed.id, fromMe: false, ts: (1_765_584_000_000 + index * 1_000) as EpochMs, kind: seed.content ? 'text' : KIND[block], text: null, mediaMime: seed.mime ?? 'image/jpeg', source: 'live', raw: encodeRaw(info) })
				return [seed.id, messageKey(stored.id)]
			}),
		)
	})
	await abortAllDurableObjects()
	return keys
}

export interface Served {
	body?: Uint8Array | null
	status?: number
	headers?: Record<string, string>
	fail?: unknown // a rejection instead of an answer
}

/** Stands in for WhatsApp's CDN: answers each request with `serve(url)` and records it. The unit project has no network, and a test never reaches the real CDN. */
export function serveCdn(serve: (url: string) => Served | Promise<Served>) {
	const requests: { url: string; headers: Record<string, string>; redirect: string | undefined }[] = []
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const url = input instanceof Request ? input.url : String(input)
		requests.push({ url, headers: Object.fromEntries(new Headers(init?.headers)), redirect: init?.redirect })
		const served = await serve(url)
		if (served.fail !== undefined) throw served.fail as Error
		const body = served.body === undefined ? null : served.body
		return new Response(body as BodyInit | null, { status: served.status ?? 200, headers: { ...(body ? { 'content-length': String(body.length) } : {}), ...served.headers } })
	})
	return requests
}

export const download = (account: string, key: string) => asAgent(`/v1/accounts/${account}/messages/${key}/media`)
export { api }
