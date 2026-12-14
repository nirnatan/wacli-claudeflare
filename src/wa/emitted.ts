import type { BaileysEventEmitter, BaileysEventMap } from 'baileys'
import { numberOf } from '../store/ids'

/** What Baileys emitted for one message before its event buffer merged anything into it. Times are in seconds, as Baileys gives them. */
export interface Emitted {
	sentAt: number // the message's own time; 0 until the message itself is emitted
	editedAt: number // the newest edit's time, 0 for none
	live: boolean // emitted in `messages.upsert`, not only in a history set
}

/** Message id to what was emitted for it. Ingest reads it as `options.emitted`. */
export type EmittedMessages = ReadonlyMap<string, Emitted>

const entry = (seen: Map<string, Emitted>, id: string): Emitted => {
	let found = seen.get(id)
	if (!found) seen.set(id, (found = { sentAt: 0, editedAt: 0, live: false }))
	return found
}

const note = (seen: Map<string, Emitted>, event: keyof BaileysEventMap, data: unknown): void => {
	if (event === 'messages.upsert' || event === 'messaging-history.set') {
		for (const message of (data as BaileysEventMap['messages.upsert']).messages ?? []) {
			if (!message?.key?.id) continue
			const found = entry(seen, message.key.id)
			found.sentAt ||= numberOf(message.messageTimestamp) // the first emit is the message's own; a later copy may carry a merged time
			found.live ||= event === 'messages.upsert'
		}
	} else if (event === 'messages.update') {
		for (const { key, update } of data as BaileysEventMap['messages.update']) {
			if (!key?.id || !update?.message?.editedMessage) continue
			const found = entry(seen, key.id)
			found.editedAt = Math.max(found.editedAt, numberOf(update.messageTimestamp))
		}
	}
}

/**
 * Wraps `ev.emit` so every message, and every edit, Baileys emits is noted as it is emitted. The buffer merges a `messages.update` into a pending
 * message with `Object.assign` (`Utils/event-buffer.js` about 425-438), so a receipt's or an edit's `messageTimestamp` replaces the message's own,
 * and it hands over a live message whose key is in the pending history set inside that set (about 414). Every socket layer calls `ev.emit` on this
 * one object, so the wrapper sees each event first. Install it right after `makeWASocket` returns, once per socket.
 */
export const tapEmitted = (ev: Pick<BaileysEventEmitter, 'emit'>): EmittedMessages => {
	const seen = new Map<string, Emitted>()
	const emit = ev.emit.bind(ev)
	ev.emit = <T extends keyof BaileysEventMap>(event: T, data: BaileysEventMap[T]): boolean => {
		try {
			note(seen, event, data)
		} catch {} // a malformed event is ingest's to count; Baileys' own handling of it must go on
		return emit(event, data)
	}
	return seen
}
