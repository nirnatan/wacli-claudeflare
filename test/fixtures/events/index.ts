import { addTransactionCapability, makeEventBuffer, proto } from 'baileys'
import { LIDMappingStore } from 'baileys/lib/Signal/lid-mapping.js'
import type { BaileysEventMap, Chat, ChatMutation, WAMessage, WAMessageKey, WAMessageUpdate } from 'baileys'
import { Sql } from '../../../src/db/sql'
import { ingest } from '../../../src/ingest/ingest'
import type { IngestEvents, IngestOptions, IngestResult } from '../../../src/ingest/types'
import { AuthStore } from '../../../src/wa/auth-store'
import { tapEmitted } from '../../../src/wa/emitted'
import { silentLogger } from '../../silent-logger'

/** Test numbers only: the 555 range and a made-up LID. */
export const ME = '15559990000@s.whatsapp.net'
export const ME_LID = '11112223334445@lid'
export const ANN = '15550001111@s.whatsapp.net'
export const ANN_LID = '24680135792468@lid'
export const BOB = '15550002222@s.whatsapp.net'
export const BOB_LID = '97531246809753@lid'
export const GROUP = '120363000000000001@g.us'

export const RECEIVED = 1_765_584_100_000 // the receive time of every map, in ms
export const T0 = 1_765_584_000 // a message time, in seconds
export const { Status, StubType } = proto.WebMessageInfo
export type StatusValue = proto.WebMessageInfo.Status

export const OPTIONS: IngestOptions = { receivedAt: RECEIVED, me: [ME, ME_LID], emitted: new Map(), history: { messages: Number.POSITIVE_INFINITY, rows: Number.POSITIVE_INFINITY } }

export interface MessageInit {
	id: string
	chat?: string // the key's remoteJid
	at?: number // seconds after T0
	fromMe?: boolean
	participant?: string
	alt?: string // remoteJidAlt
	participantAlt?: string
	message?: proto.IMessage
	text?: string
	pushName?: string
	status?: proto.WebMessageInfo.Status
	stub?: proto.WebMessageInfo.StubType
	extra?: proto.IWebMessageInfo
}

/** A message as Baileys hands it over: a `proto.WebMessageInfo` with the extra key fields it adds. */
export const message = ({ id, chat = ANN, at = 0, fromMe = false, participant, alt, participantAlt, message: content, text, pushName, status, stub, extra }: MessageInit): WAMessage => {
	const info = proto.WebMessageInfo.fromObject({
		key: { remoteJid: chat, fromMe, id, participant },
		messageTimestamp: T0 + at,
		pushName,
		status,
		messageStubType: stub,
		message: content ?? (text === undefined ? undefined : { conversation: text }),
		...extra,
	})
	Object.assign(info.key as object, { remoteJidAlt: alt, participantAlt }) // Baileys adds these to the decoded key; the proto has no field for them
	return info as WAMessage
}

export const upsert = (...messages: WAMessage[]): Pick<BaileysEventMap, 'messages.upsert'> => ({ 'messages.upsert': { messages, type: 'notify' } })

export const update = (key: WAMessageKey, change: WAMessageUpdate['update']): WAMessageUpdate => ({ key, update: change })

export const keyOf = (id: string, chat = ANN, fromMe = false, extra: Partial<WAMessageKey> = {}): WAMessageKey => ({ remoteJid: chat, fromMe, id, ...extra })

/** The edit of message `id`, as `Utils/process-message.js` emits it for a MESSAGE_EDIT protocol message. */
export const edit = (id: string, text: string, at: number, chat = ANN): WAMessageUpdate =>
	update(keyOf(id, chat), { message: { editedMessage: { message: { conversation: text } } }, messageTimestamp: T0 + at })

/** The revoke of message `id`, as `Utils/process-message.js` emits it for a REVOKE protocol message. */
export const revoke = (id: string, chat = ANN): WAMessageUpdate => update(keyOf(id, chat), { message: null, messageStubType: StubType.REVOKE })

export const reaction = (target: WAMessageKey, text: string, at: number, by: WAMessageKey = keyOf(`R${at}`, target.remoteJid ?? ANN)): { key: WAMessageKey; reaction: proto.IReaction } => ({
	key: target,
	reaction: { key: by, text, senderTimestampMs: (T0 + at) * 1000 },
})

export const chat = (init: Chat): Chat => proto.Conversation.fromObject(init)

/** Runs `ingest` with the fixture's options, and the counters it returns. */
export const run = (sql: Sql, events: IngestEvents, options: Partial<IngestOptions> = {}): IngestResult => ingest(sql, events, { ...OPTIONS, ...options })

/** Stores LID mappings as a live socket does: Baileys' own `LIDMappingStore` over this account's key store. */
export const storeMappings = (sql: Sql, ...pairs: { lid: string; pn: string }[]): Promise<void> =>
	new LIDMappingStore(addTransactionCapability(new AuthStore(sql).keys, silentLogger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 }), silentLogger).storeLIDPNMappings(pairs)

/**
 * Baileys' own event buffer, with the tap the sync installs. `flush` buffers, runs `emits`, flushes, and returns the one map `ev.process` handed
 * over, so a test sees what the buffer made of its events, not what it emitted. `ingest` passes the tap's notes as `emitted`.
 */
export const realBuffer = () => {
	const ev = makeEventBuffer(silentLogger)
	const emitted = tapEmitted(ev)
	let flushed: IngestEvents = {}
	ev.process((map) => {
		flushed = map
	})
	return {
		emitted,
		emit: <T extends keyof BaileysEventMap>(event: T, data: BaileysEventMap[T]): void => {
			ev.emit(event, data)
		},
		flush(emits: () => void): IngestEvents {
			flushed = {}
			ev.buffer()
			emits()
			ev.flush()
			return flushed
		},
		ingest(sql: Sql, map: IngestEvents, options: Partial<IngestOptions> = {}): IngestResult {
			return run(sql, map, { emitted, ...options })
		},
	}
}

/** A delivery or read receipt for a message in a one-to-one chat, as `Socket/messages-recv.js` (about 1199) emits it. */
export const receiptUpdate = (key: WAMessageKey, status: proto.WebMessageInfo.Status, at: number): WAMessageUpdate => update(key, { status, messageTimestamp: T0 + at })

/** App-state mutations as `decodeSyncdSnapshot` hands them to `processSyncAction`. Their times are milliseconds. */
export const PIN_AT = (T0 + 5) * 1000
export const MUTE_UNTIL = (T0 + 3600) * 1000

const mutation = (index: string[], value: proto.ISyncActionValue): ChatMutation => ({ syncAction: proto.SyncActionData.fromObject({ value }), index })
export const archive = (jid: string) => mutation(['archive', jid], { archiveChatAction: { archived: true } })
export const unarchive = (jid: string) => mutation(['archive', jid], { archiveChatAction: { archived: false } })
export const markedRead = (jid: string) => mutation(['markChatAsRead', jid], { markChatAsReadAction: { read: true } })
export const pin = (jid: string) => mutation(['pin_v1', jid], { timestamp: PIN_AT, pinAction: { pinned: true } })
export const mute = (jid: string) => mutation(['mute', jid], { muteAction: { muted: true, muteEndTimestamp: MUTE_UNTIL } })
export const markedUnread = (jid: string, lastMessageAt = T0 + 10) => mutation(['markChatAsRead', jid], { markChatAsReadAction: { read: false, messageRange: { lastMessageTimestamp: lastMessageAt } } })
export const savedContact = (pn: string, lid: string, fullName: string) => mutation(['contact', pn], { contactAction: { fullName, lidJid: lid } }) // `processContactAction` emits `contacts.upsert`, then `lid-mapping.update`
export const deleted = (jid: string) => mutation(['deleteChat', jid, '1'], { deleteChatAction: {} })
