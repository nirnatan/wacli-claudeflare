import { makeEventBuffer, proto } from 'baileys'
import type { BaileysEventMap, WAMessage } from 'baileys'
import { describe, expect, it } from 'vitest'
import { tapEmitted } from '../src/wa/emitted'
import { silentLogger } from '../src/wa/socket-options'

const T0 = 1_765_584_000
const message = (id: string, at: number): WAMessage => proto.WebMessageInfo.fromObject({ key: { remoteJid: '15550001111@s.whatsapp.net', id }, messageTimestamp: T0 + at, message: { conversation: 'x' } }) as WAMessage
const edit = (id: string, at: number) => ({ key: { remoteJid: '15550001111@s.whatsapp.net', id }, update: { message: { editedMessage: { message: { conversation: 'edited' } } }, messageTimestamp: T0 + at } })

/** Baileys' own buffer with the tap on it, and the one map each flush hands to `ev.process`. */
const tapped = () => {
	const ev = makeEventBuffer(silentLogger)
	const emitted = tapEmitted(ev)
	const maps: Partial<BaileysEventMap>[] = []
	ev.process((map) => {
		maps.push(map)
	})
	return { ev, emitted, maps }
}

describe('tapEmitted', () => {
	it('notes a message\'s own time before the buffer gives it a receipt\'s, the newest edit, the highest status, and whether it came live', () => {
		const { ev, emitted, maps } = tapped()
		ev.buffer()
		ev.emit('messaging-history.set', { chats: [], contacts: [], messages: [message('H', 1), { key: {} }], isLatest: true })
		ev.emit('messages.upsert', { type: 'notify', messages: [message('H', 9)] })
		ev.emit('messages.update', [edit('H', 30), edit('H', 20), { key: { remoteJid: '15550001111@s.whatsapp.net', id: 'H' }, update: { status: proto.WebMessageInfo.Status.READ, messageTimestamp: T0 + 40 } }])
		ev.emit('messages.update', [{ key: { remoteJid: '15550001111@s.whatsapp.net', id: 'H' }, update: { status: proto.WebMessageInfo.Status.DELIVERY_ACK, messageTimestamp: T0 + 41 } }])
		ev.flush()
		expect(emitted.get('H')).toEqual({ sentAt: T0 + 1, editedAt: T0 + 30, status: proto.WebMessageInfo.Status.READ, live: true })
		expect(emitted.size).toBe(1)
		expect(maps[0]?.['messaging-history.set']?.messages[0]?.messageTimestamp).toBe(T0 + 41) // what the buffer made of it
	})

	it('notes a message the buffer is not holding, which goes straight through', () => {
		const { ev, emitted, maps } = tapped()
		ev.emit('messages.upsert', { type: 'notify', messages: [message('D', 3)] })
		expect(emitted.get('D')).toEqual({ sentAt: T0 + 3, editedAt: 0, status: null, live: true })
		expect(maps).toHaveLength(1)
	})

	it('never throws into Baileys: an event it cannot read still reaches the emitter', () => {
		const passed: unknown[] = []
		const ev = { emit: (_event: string, data: unknown) => passed.push(data) > 0 }
		const emitted = tapEmitted(ev as never)
		const updates = [{ update: {} }, { key: { id: 'X' } }, { key: { id: 'Y' }, update: {} }]
		expect([ev.emit('messages.update', 7), ev.emit('messaging-history.set', {}), ev.emit('messages.update', updates), ev.emit('chats.update', [])]).toEqual([true, true, true, true])
		expect(passed).toEqual([7, {}, updates, []])
		expect(emitted.size).toBe(0)
	})
})
