import { extractMessageContent, getContentType, proto, toNumber } from 'baileys'
import type { ChatId, MessageKind, NewMessage } from '../../src/store/types'
import { installBufferShim } from '../../src/wa/buffer-shim'

installBufferShim() // the account installs it; a fixture built outside an account object needs it to encode

/** A small deterministic generator, so a fixture is the same on every run. */
export const prng = (seed: number) => () => {
	seed = (seed + 0x6d2b79f5) | 0
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const WORDS = 'the of and to in is you that it he was for on are as with his they at be this from have or by one had not but what all were when we there can an your which their said if do will each about how up out them then she many some so these would other into has more her two like him see time could no make than first been its who now people my made over did down only way find use may water long little very after words called just where most know get through back much before go good new write our used me man too any day same right look think also around another came come work three word must because does part even place well such here take why things help put years different away again off went old number great tell men say small every found still between name should home big give air line set own under read last never us left end along while might next sound below saw something thought both few those always looked show large often together asked house don world going want school important until form food keep children feet land side without boy once animals life enough took sometimes four head above kind began almost live page got earth need far hand high year mother light parts country father let night following picture being study second eyes soon times story boys since white days ever paper hard near sentence better best across during today however sure knew try told young sun thing whole hear example heard several change answer room sea against top turned learn point city play toward five using himself usually'.split(' ')

const bytes = (rand: () => number, n: number): Uint8Array => Uint8Array.from({ length: n }, () => Math.floor(rand() * 256))
const token = (rand: () => number, n: number): string => Array.from({ length: n }, () => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_'[Math.floor(rand() * 64)]).join('')
const sentence = (rand: () => number, min: number, max: number): string => Array.from({ length: min + Math.floor(rand() * (max - min + 1)) }, () => WORDS[Math.floor(rand() * WORDS.length)]).join(' ')

const KIND_OF: Partial<Record<keyof proto.IMessage, MessageKind>> = {
	conversation: 'text',
	extendedTextMessage: 'text',
	imageMessage: 'image',
	videoMessage: 'video',
	audioMessage: 'audio',
	documentMessage: 'document',
	stickerMessage: 'sticker',
	locationMessage: 'location',
	contactMessage: 'contact',
	pollCreationMessage: 'poll',
}

/** The sender's side of every message: the device list and the secret WhatsApp attaches to messages from current clients. */
const messageContextInfo = (rand: () => number): proto.IMessageContextInfo => ({
	deviceListMetadata: { senderKeyHash: bytes(rand, 10), senderTimestamp: 1_765_000_000, recipientKeyHash: bytes(rand, 10), recipientTimestamp: 1_765_000_000 },
	deviceListMetadataVersion: 2,
	messageSecret: bytes(rand, 32),
})

const media = (rand: () => number) => ({
	url: `https://mmg.whatsapp.net/o1/v/t24/f2/m232/${token(rand, 60)}?ccb=11-4&oh=${token(rand, 32)}&oe=${token(rand, 8)}&_nc_sid=5e03e0`,
	directPath: `/o1/v/t24/f2/m232/${token(rand, 60)}?ccb=11-4&oh=${token(rand, 32)}&oe=${token(rand, 8)}`,
	mediaKey: bytes(rand, 32),
	fileSha256: bytes(rand, 32),
	fileEncSha256: bytes(rand, 32),
	mediaKeyTimestamp: 1_765_000_000,
})

/**
 * Message `i` of a chat as Baileys hands it over: a real `proto.WebMessageInfo` of one of the shapes a chat holds (mostly plain text, some
 * replies, photos, voice notes, video, documents, stickers), with the thumbnail already removed, which is what the store keeps in `raw`.
 */
export function shapedMessage(i: number, chatId: ChatId, ts: number): { row: NewMessage; info: proto.IWebMessageInfo } {
	const rand = prng(i + 1)
	const roll = rand()
	const jid = '15550001111@s.whatsapp.net'
	const fromMe = rand() < 0.4
	const key = { remoteJid: jid, fromMe, id: `3EB0${token(rand, 18).toUpperCase().replace(/[-_]/g, 'A')}` }
	let message: proto.IMessage
	if (roll < 0.58) message = { conversation: sentence(rand, 2, 24) }
	else if (roll < 0.7)
		message = { extendedTextMessage: { text: sentence(rand, 3, 30), contextInfo: { stanzaId: `3EB0${token(rand, 18)}`, participant: jid, quotedMessage: { conversation: sentence(rand, 3, 20) } } } }
	else if (roll < 0.84) message = { imageMessage: { ...media(rand), mimetype: 'image/jpeg', caption: rand() < 0.5 ? sentence(rand, 2, 12) : undefined, fileLength: 40_000 + Math.floor(rand() * 400_000), height: 1280, width: 960, viewOnce: false } }
	else if (roll < 0.9) message = { audioMessage: { ...media(rand), mimetype: 'audio/ogg; codecs=opus', fileLength: 8_000 + Math.floor(rand() * 60_000), seconds: 3 + Math.floor(rand() * 60), ptt: true, waveform: bytes(rand, 64) } }
	else if (roll < 0.94) message = { videoMessage: { ...media(rand), mimetype: 'video/mp4', caption: rand() < 0.3 ? sentence(rand, 2, 8) : undefined, fileLength: 500_000 + Math.floor(rand() * 5_000_000), seconds: 5 + Math.floor(rand() * 40), height: 848, width: 480 } }
	else if (roll < 0.97) message = { documentMessage: { ...media(rand), mimetype: 'application/pdf', title: `${token(rand, 8)}.pdf`, fileName: `${token(rand, 8)}.pdf`, fileLength: 20_000 + Math.floor(rand() * 900_000), pageCount: 1 + Math.floor(rand() * 20) } }
	else message = { stickerMessage: { ...media(rand), mimetype: 'image/webp', fileLength: 20_000, height: 512, width: 512, isAnimated: false } }
	message.messageContextInfo = messageContextInfo(rand)
	const info: proto.IWebMessageInfo = { key, messageTimestamp: Math.floor(ts / 1000), pushName: fromMe ? undefined : 'Ann', status: fromMe ? proto.WebMessageInfo.Status.READ : undefined, message }
	// Baileys' own helpers decide what the message is, so the fixture has the kind and text a real sync would store.
	const content = extractMessageContent(message)
	const type = getContentType(content)
	const typed = type ? (content?.[type] as { text?: string | null; caption?: string | null; fileLength?: unknown; mimetype?: string | null } | string | undefined) : undefined
	const body = typeof typed === 'string' ? typed : (typed?.text ?? typed?.caption ?? null)
	const kind = (type && KIND_OF[type]) || 'other'
	const quoted = content?.extendedTextMessage?.contextInfo?.stanzaId ?? null
	return {
		info,
		row: {
			chatId,
			waId: key.id,
			fromMe,
			senderJid: null,
			ts,
			kind,
			text: body,
			quotedWaId: quoted,
			mediaMime: typeof typed === 'object' ? (typed?.mimetype ?? null) : null,
			mediaSize: typeof typed === 'object' && typed?.fileLength !== undefined ? toNumber(typed.fileLength as number) : null,
			status: fromMe ? 4 : null,
			source: 'live',
			raw: proto.WebMessageInfo.encode(proto.WebMessageInfo.fromObject(info)).finish(),
		},
	}
}
