import { extractMessageContent, getContentType, proto } from 'baileys'
import { numberOf } from '../store/ids'
import type { MessageKind } from '../store/types'

const KIND_OF: Partial<Record<keyof proto.IMessage, MessageKind>> = {
	conversation: 'text',
	extendedTextMessage: 'text',
	imageMessage: 'image',
	videoMessage: 'video',
	audioMessage: 'audio',
	documentMessage: 'document',
	stickerMessage: 'sticker',
	locationMessage: 'location',
	liveLocationMessage: 'location',
	contactMessage: 'contact',
	contactsArrayMessage: 'contact',
	pollCreationMessage: 'poll',
	pollCreationMessageV2: 'poll',
	pollCreationMessageV3: 'poll',
}

/** The kinds whose content is a file, so the ones with a mime type and a size, and the ones `raw: 'media'` keeps. */
export const MEDIA_KINDS: ReadonlySet<MessageKind> = new Set(['image', 'video', 'audio', 'document', 'sticker'])

/** The parts of a content block the store reads; every block that has one of them names it this way. */
interface Part {
	text?: string | null
	caption?: string | null
	mimetype?: string | null
	fileLength?: unknown
	fileName?: string | null
	title?: string | null
	contextInfo?: proto.IContextInfo | null
}

export interface Described {
	kind: MessageKind
	text: string | null
	quotedWaId: string | null
	mediaMime: string | null
	mediaSize: number | null
	mediaName: string | null
}

/** What the store keeps of a message's content, read by Baileys' own `extractMessageContent` and `getContentType`, which unwrap ephemeral, view-once and edited messages. */
export const describeContent = (content: proto.IMessage | null | undefined): Described => {
	const inner = extractMessageContent(content)
	const type = getContentType(inner)
	const kind = (type && KIND_OF[type]) || 'other'
	const block = type ? (inner?.[type] as Part | string | null | undefined) : undefined
	const part = typeof block === 'object' && block !== null ? block : undefined // `conversation` is a bare string
	const media = MEDIA_KINDS.has(kind)
	return {
		kind,
		text: (typeof block === 'string' ? block : (part?.text ?? part?.caption)) || null, // '' is no text, and would index nothing
		quotedWaId: part?.contextInfo?.stanzaId ?? null,
		mediaMime: media ? (part?.mimetype ?? null) : null,
		mediaSize: media && part?.fileLength != null ? numberOf(part.fileLength) : null,
		mediaName: media ? (part?.fileName ?? part?.title ?? null) : null,
	}
}

type Holder = Record<string, unknown>
const MAX_DEPTH = 24 // a malformed message nested deeper is left as it is

/** Every object that holds a `jpegThumbnail`: the message's own media, and the quoted and wrapped messages inside it. */
const thumbnailHolders = (node: unknown, found: Holder[] = [], depth = 0): Holder[] => {
	if (typeof node !== 'object' || node === null || node instanceof Uint8Array || depth > MAX_DEPTH) return found
	if (Array.isArray(node)) {
		for (const item of node) thumbnailHolders(item, found, depth + 1)
		return found
	}
	for (const [name, value] of Object.entries(node)) {
		if (name === 'jpegThumbnail') found.push(node as Holder)
		else thumbnailHolders(value, found, depth + 1)
	}
	return found
}

/**
 * The message as `proto.WebMessageInfo` bytes, with every `jpegThumbnail` left out (the store would keep them as the largest part of a photo
 * message). The thumbnails are taken off the caller's message for the encode and put back, so the caller's object is as it was.
 */
export const encodeRaw = (info: proto.IWebMessageInfo): Uint8Array => {
	const holders = thumbnailHolders(info)
	const thumbnails = holders.map((holder) => holder.jpegThumbnail)
	for (const holder of holders) holder.jpegThumbnail = null
	try {
		return proto.WebMessageInfo.encode(proto.WebMessageInfo.fromObject(info)).finish()
	} finally {
		holders.forEach((holder, i) => {
			holder.jpegThumbnail = thumbnails[i]
		})
	}
}
