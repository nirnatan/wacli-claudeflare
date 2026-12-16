import type { BaileysEventEmitter, BaileysEventMap, proto } from 'baileys'
import { numberOf } from '../store/ids'

/** What Baileys emitted for one message before its event buffer merged anything into it. Times are in seconds, as Baileys gives them. */
export interface Emitted {
	sentAt: number // the message's own time; 0 until the message itself is emitted
	editedAt: number // the newest edit's time, 0 for none
	status: proto.WebMessageInfo.Status | null // the highest status emitted for it; the buffer keeps only the last one merged
	live: boolean // emitted in `messages.upsert`, not only in a history set
}

/** Message id to what was emitted for it. Ingest reads it as `options.emitted`. */
export type EmittedMessages = ReadonlyMap<string, Emitted>

const entry = (seen: Map<string, Emitted>, id: string): Emitted => {
	let found = seen.get(id)
	if (!found) seen.set(id, (found = { sentAt: 0, editedAt: 0, status: null, live: false }))
	return found
}

const raise = (found: Emitted, status: proto.WebMessageInfo.Status | null | undefined): void => {
	if (status !== null && status !== undefined && (found.status === null || status > found.status)) found.status = status
}

const note = (seen: Map<string, Emitted>, event: keyof BaileysEventMap, data: unknown): void => {
	if (event === 'messages.upsert' || event === 'messaging-history.set') {
		for (const message of (data as BaileysEventMap['messages.upsert']).messages ?? []) {
			if (!message?.key?.id) continue
			const found = entry(seen, message.key.id)
			found.sentAt ||= numberOf(message.messageTimestamp) // the first emit is the message's own; a later copy may carry a merged time
			found.live ||= event === 'messages.upsert'
			raise(found, message.status)
		}
	} else if (event === 'messages.update') {
		for (const { key, update } of data as BaileysEventMap['messages.update']) {
			const edited = update?.message?.editedMessage
			if (!key?.id || (!edited && (update?.status === null || update?.status === undefined))) continue
			const found = entry(seen, key.id)
			if (edited) found.editedAt = Math.max(found.editedAt, numberOf(update.messageTimestamp))
			raise(found, update.status)
		}
	}
}

/**
 * Wraps `ev.emit` so every message, edit and status Baileys emits is noted as it is emitted. The buffer merges a `messages.update` into a pending
 * message with `Object.assign` (`Utils/event-buffer.js` about 425-438), so a receipt's or an edit's `messageTimestamp` replaces the message's own and
 * the last `status` merged replaces a higher one, and it hands over a live message whose key is in the pending history set inside that set (about
 * 414). Every socket layer calls `ev.emit` on this one object, so the wrapper sees each event first. Install it right after `makeWASocket` returns, once per socket.
 * `also` sees every event in the order Baileys emitted it, which the buffer does not keep.
 */
export const tapEmitted = (ev: Pick<BaileysEventEmitter, 'emit'>, also: (event: keyof BaileysEventMap, data: unknown) => void = () => {}): EmittedMessages => {
	const seen = new Map<string, Emitted>()
	const emit = ev.emit.bind(ev)
	ev.emit = <T extends keyof BaileysEventMap>(event: T, data: BaileysEventMap[T]): boolean => {
		try {
			note(seen, event, data)
		} catch {} // a malformed event is ingest's to count; Baileys' own handling of it must go on
		try {
			also(event, data)
		} catch {} // apart from `note`: what one cannot read must not hide the event from the other
		return emit(event, data)
	}
	return seen
}
