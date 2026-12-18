import { DEF_MEDIA_HOST, extractMessageContent, getContentType, getUrlFromDirectPath, proto } from 'baileys'
import { numberOf } from '../store/ids'

/** The five kinds of file a message holds, named as Baileys names the key it derives from. */
export type MediaType = 'image' | 'video' | 'audio' | 'document' | 'sticker'

const BLOCK_OF = { imageMessage: 'image', videoMessage: 'video', audioMessage: 'audio', documentMessage: 'document', stickerMessage: 'sticker' } as const satisfies Partial<Record<keyof proto.IMessage, MediaType>>

type Block = proto.Message.IImageMessage & proto.Message.IVideoMessage & proto.Message.IAudioMessage & proto.Message.IDocumentMessage & proto.Message.IStickerMessage

export interface MediaPart {
	type: MediaType
	mediaKey: Uint8Array
	location: URL | null // where WhatsApp's CDN keeps the encrypted file; null when the message names none the service will fetch
	size: number | null // the file's own length, as the sender stated it
	mime: string | null
	fileName: string | null
	sha256: string | null // the file's SHA-256 as the sender stated it, base64 as in the message
}

/** Only WhatsApp's own hosts: the message is another person's, so its address is theirs to write and is never fetched as given. */
const WA_HOST = /^(?:[a-z0-9-]+\.)*whatsapp\.net$/

/** The CDN address Baileys would use (`downloadContentFromMessage`: the host of `url` with the `directPath`, or `url` itself), kept only when it is `https` on a `whatsapp.net` host, with no credentials and no port. */
function locationOf({ url, directPath }: Block): URL | null {
	try {
		const own = url ? new URL(url) : null
		const target = directPath ? new URL(getUrlFromDirectPath(directPath, own && WA_HOST.test(own.hostname) ? own.host : DEF_MEDIA_HOST)) : own
		return target && target.protocol === 'https:' && WA_HOST.test(target.hostname) && target.port === '' && target.username === '' && target.password === '' ? target : null
	} catch {
		return null
	}
}

/** The file of a stored message, read with Baileys' own `extractMessageContent` and `getContentType` (they unwrap ephemeral, view-once and edited messages); null when the message holds none or its key is missing. */
export function mediaPartOf(raw: Uint8Array): MediaPart | null {
	const content = extractMessageContent(proto.WebMessageInfo.decode(raw).message)
	const name = content && getContentType(content)
	if (!content || !name || !Object.hasOwn(BLOCK_OF, name)) return null
	const block = content[name] as Block | null | undefined
	if (!block?.mediaKey?.length) return null
	return { type: BLOCK_OF[name as keyof typeof BLOCK_OF], mediaKey: block.mediaKey, location: locationOf(block), size: block.fileLength == null ? null : numberOf(block.fileLength), mime: block.mimetype ?? null, fileName: block.fileName ?? null, sha256: block.fileSha256?.length === 32 ? Buffer.from(block.fileSha256).toString('base64') : null }
}
