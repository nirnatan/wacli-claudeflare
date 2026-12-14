import { describe, expect, it } from 'vitest'
import type { Sql } from '../../src/db/sql'
import { findChat } from '../../src/store/chats'
import { getMessageByKey } from '../../src/store/messages'
import { ANN, edit, keyOf, message, realBuffer, receiptUpdate, Status, StubType, T0, update, upsert } from '../fixtures/events'
import { withStore } from '../store/helpers'

// Every map here is what Baileys' own buffer made of the events, as `ev.process` hands it over; see AGENTS.md, "Testing lessons".

const stored = (sql: Sql, id: string) => getMessageByKey(sql, findChat(sql, [ANN])!.row.id, id)
const ms = (at: number) => (T0 + at) * 1000

describe('the time of a message the buffer merged an update into', () => {
	it('is the message\'s own, not its delivery receipt\'s, for a message we sent', () =>
		withStore((sql) => {
			const bus = realBuffer()
			const map = bus.flush(() => {
				bus.emit('messages.upsert', upsert(message({ id: 'S', fromMe: true, text: 'sent', status: Status.SERVER_ACK }))['messages.upsert'])
				bus.emit('messages.update', [receiptUpdate(keyOf('S', ANN, true), Status.DELIVERY_ACK, 30)])
			})
			expect(map['messages.upsert']?.messages[0]?.messageTimestamp).toBe(T0 + 30) // what the buffer did
			expect(map['messages.update']).toBeUndefined()
			bus.ingest(sql, map)
			expect(stored(sql, 'S')).toMatchObject({ ts: ms(0), status: Status.DELIVERY_ACK })
			expect(findChat(sql, [ANN])?.row.lastMessageAt).toBe(ms(0))
		}))

	it('is the message\'s own, not the time it was read on the phone, and the read message is not unread', () =>
		withStore((sql) => {
			const bus = realBuffer()
			const map = bus.flush(() => {
				bus.emit('messages.upsert', upsert(message({ id: 'I', text: 'incoming' }))['messages.upsert'])
				bus.emit('messages.update', [receiptUpdate(keyOf('I'), Status.READ, 40)])
			})
			const result = bus.ingest(sql, map)
			expect(stored(sql, 'I')).toMatchObject({ ts: ms(0), status: Status.READ })
			expect(result.newestMessageAt).toBe(ms(0))
			expect(findChat(sql, [ANN])?.row.unreadCount).toBe(0)
		}))

	it('is the message\'s own for an edit merged into it, which stores the edited text with the edit\'s time, even when a receipt came after', () =>
		withStore((sql) => {
			const bus = realBuffer()
			const map = bus.flush(() => {
				bus.emit('messages.upsert', upsert(message({ id: 'E', text: 'original words' }))['messages.upsert'])
				bus.emit('messages.update', [edit('E', 'edited words', 50)])
				bus.emit('messages.update', [receiptUpdate(keyOf('E'), Status.READ, 60)])
			})
			expect(map['messages.upsert']?.messages[0]?.messageTimestamp).toBe(T0 + 60)
			bus.ingest(sql, map)
			expect(stored(sql, 'E')).toMatchObject({ ts: ms(0), text: 'edited words', editedAt: ms(50) })
		}))

	it('is the message\'s own when an update came before the message, which the buffer then absorbs', () =>
		withStore((sql) => {
			const bus = realBuffer()
			const map = bus.flush(() => {
				bus.emit('messages.update', [receiptUpdate(keyOf('S', ANN, true), Status.DELIVERY_ACK, 30)])
				bus.emit('messages.upsert', upsert(message({ id: 'S', fromMe: true, text: 'sent', status: Status.SERVER_ACK }))['messages.upsert'])
			})
			bus.ingest(sql, map)
			expect(stored(sql, 'S')).toMatchObject({ ts: ms(0), status: Status.DELIVERY_ACK })
		}))

	it('is the message\'s own across two flushes, where the receipt and the edit arrive as updates of the stored row', () =>
		withStore((sql) => {
			const bus = realBuffer()
			bus.ingest(sql, bus.flush(() => bus.emit('messages.upsert', upsert(message({ id: 'E', text: 'original words' }))['messages.upsert'])))
			const second = bus.flush(() => {
				bus.emit('messages.update', [receiptUpdate(keyOf('E'), Status.READ, 40)])
				bus.emit('messages.update', [edit('E', 'edited words', 50)])
			})
			expect(second['messages.update']).toHaveLength(1) // the buffer merged the two updates of one key
			bus.ingest(sql, second)
			expect(stored(sql, 'E')).toMatchObject({ ts: ms(0), text: 'edited words', editedAt: ms(50), status: Status.READ })
			expect(findChat(sql, [ANN])?.row).toMatchObject({ lastMessageAt: ms(0), unreadCount: 0 })
		}))

	it('is the edit\'s for a stored message whose edit and later receipt the buffer merged, so a later edit still applies', () =>
		withStore((sql) => {
			const bus = realBuffer()
			bus.ingest(sql, bus.flush(() => bus.emit('messages.upsert', upsert(message({ id: 'E', text: 'original words' }))['messages.upsert'])))
			const second = bus.flush(() => {
				bus.emit('messages.update', [edit('E', 'first edit', 50)])
				bus.emit('messages.update', [receiptUpdate(keyOf('E'), Status.READ, 90)])
			})
			expect(second['messages.update']?.[0]?.update.messageTimestamp).toBe(T0 + 90) // what the buffer did
			bus.ingest(sql, second)
			expect(stored(sql, 'E')).toMatchObject({ ts: ms(0), text: 'first edit', editedAt: ms(50) })
			bus.ingest(sql, bus.flush(() => bus.emit('messages.update', [edit('E', 'second edit', 70)])))
			expect(stored(sql, 'E')).toMatchObject({ text: 'second edit', editedAt: ms(70) })
		}))

	it('falls back to the merged time when the caller passed no note of the message, which is why the sync must install the tap', () =>
		withStore((sql) => {
			const bus = realBuffer()
			const map = bus.flush(() => {
				bus.emit('messages.upsert', upsert(message({ id: 'S', fromMe: true, text: 'sent' }))['messages.upsert'])
				bus.emit('messages.update', [receiptUpdate(keyOf('S', ANN, true), Status.DELIVERY_ACK, 30)])
			})
			bus.ingest(sql, map, { emitted: new Map() })
			expect(stored(sql, 'S')?.ts).toBe(ms(30))
			const edited = bus.flush(() => {
				bus.emit('messages.upsert', upsert(message({ id: 'E', text: 'original' }))['messages.upsert'])
				bus.emit('messages.update', [edit('E', 'edited', 50)])
			})
			bus.ingest(sql, edited, { emitted: new Map() })
			expect(stored(sql, 'E')).toMatchObject({ ts: ms(50), editedAt: ms(50) })
		}))
})

describe('the status of a message the buffer merged two receipts into', () => {
	const sent = (id: string) => upsert(message({ id, fromMe: true, text: 'sent', status: Status.SERVER_ACK }))['messages.upsert']

	it('is the highest emitted, not the last, for a stored message and for one stored in the same flush', () =>
		withStore((sql) => {
			const bus = realBuffer()
			bus.ingest(sql, bus.flush(() => bus.emit('messages.upsert', sent('S'))))
			const map = bus.flush(() => {
				bus.emit('messages.upsert', sent('P'))
				for (const id of ['S', 'P']) {
					bus.emit('messages.update', [receiptUpdate(keyOf(id, ANN, true), Status.READ, 20)])
					bus.emit('messages.update', [receiptUpdate(keyOf(id, ANN, true), Status.DELIVERY_ACK, 10)])
				}
			})
			expect(map['messages.update']?.[0]?.update.status).toBe(Status.DELIVERY_ACK) // what the buffer did
			expect(map['messages.upsert']?.messages[0]?.status).toBe(Status.DELIVERY_ACK)
			bus.ingest(sql, map)
			expect(stored(sql, 'S')?.status).toBe(Status.READ)
			expect(stored(sql, 'P')?.status).toBe(Status.READ)
		}))

	it('is the message\'s own when a lower receipt was merged into a history message', () =>
		withStore((sql) => {
			const bus = realBuffer()
			const map = bus.flush(() => {
				bus.emit('messaging-history.set', { chats: [], contacts: [], messages: [message({ id: 'H', fromMe: true, text: 'read long ago', status: Status.READ })], isLatest: true })
				bus.emit('messages.update', [receiptUpdate(keyOf('H', ANN, true), Status.DELIVERY_ACK, 10)])
			})
			expect(map['messaging-history.set']?.messages[0]?.status).toBe(Status.DELIVERY_ACK) // what the buffer did
			bus.ingest(sql, map)
			expect(stored(sql, 'H')?.status).toBe(Status.READ)
		}))

	it('is the last when the receipts came in order', () =>
		withStore((sql) => {
			const bus = realBuffer()
			bus.ingest(sql, bus.flush(() => bus.emit('messages.upsert', sent('S'))))
			bus.ingest(
				sql,
				bus.flush(() => {
					bus.emit('messages.upsert', sent('P'))
					for (const id of ['S', 'P']) {
						bus.emit('messages.update', [receiptUpdate(keyOf(id, ANN, true), Status.DELIVERY_ACK, 10)])
						bus.emit('messages.update', [receiptUpdate(keyOf(id, ANN, true), Status.READ, 20)])
					}
				}),
			)
			expect(stored(sql, 'S')?.status).toBe(Status.READ)
			expect(stored(sql, 'P')?.status).toBe(Status.READ)
			bus.ingest(sql, bus.flush(() => bus.emit('messages.update', [receiptUpdate(keyOf('S', ANN, true), Status.DELIVERY_ACK, 30)])))
			expect(stored(sql, 'S')?.status).toBe(Status.READ)
		}))
})

describe('a live message the buffer moved into a pending history set', () => {
	const flushBoth = (bus: ReturnType<typeof realBuffer>) =>
		bus.flush(() => {
			bus.emit('messaging-history.set', { chats: [], contacts: [], messages: [message({ id: 'OLD', text: 'old' }), message({ id: 'X', at: 5, text: 'sent now' })], isLatest: true })
			bus.emit('messages.upsert', upsert(message({ id: 'X', at: 5, text: 'sent now' }))['messages.upsert'])
		})

	it('is stored as live, counted unread, and outside the history cap and the budget stop', () =>
		withStore((sql) => {
			const bus = realBuffer()
			const map = flushBoth(bus)
			expect(map['messages.upsert']).toBeUndefined() // the live copy is inside the history set
			expect(map['messaging-history.set']?.messages.map((m) => m.key.id)).toEqual(['OLD', 'X'])
			const result = bus.ingest(sql, map, { history: { messages: 0, rows: 0 } })
			expect(result).toMatchObject({ messagesStored: 1, historyStored: 0, historySkipped: 1, historyStopped: 'cap' })
			expect(stored(sql, 'X')).toMatchObject({ source: 'live', ts: ms(5) })
			expect(stored(sql, 'OLD')).toBeNull()
			expect(findChat(sql, [ANN])?.row.unreadCount).toBe(1)
		}))
})

describe('a revoke the buffer merged into its own message', () => {
	it('leaves no trace and is counted as skipped: the merged message has the revoke\'s key and no content', () =>
		withStore((sql) => {
			const bus = realBuffer()
			const map = bus.flush(() => {
				bus.emit('messages.upsert', upsert(message({ id: 'M', text: 'secret' }))['messages.upsert'])
				bus.emit('messages.update', [update(keyOf('M'), { message: null, messageStubType: StubType.REVOKE, key: keyOf('REVOKE-STANZA') })])
			})
			expect(map['messages.upsert']?.messages[0]?.key.id).toBe('REVOKE-STANZA')
			expect(bus.ingest(sql, map)).toMatchObject({ messagesStored: 0, skipped: 1 })
			expect(findChat(sql, [ANN])).toBeNull()
		}))
})

describe('a voice note played', () => {
	const voice = { audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true } }

	it('is read when the buffer merged the play into it, and when the play arrives alone, after a read or not', () =>
		withStore((sql) => {
			const bus = realBuffer()
			bus.ingest(
				sql,
				bus.flush(() => {
					bus.emit('messages.upsert', upsert(message({ id: 'A', message: voice }), message({ id: 'B', at: 1, message: voice }), message({ id: 'C', at: 2, message: voice }))['messages.upsert'])
					bus.emit('messages.update', [receiptUpdate(keyOf('A'), Status.READ, 10), receiptUpdate(keyOf('A'), Status.PLAYED, 11)])
				}),
			)
			expect(stored(sql, 'A')?.status).toBe(Status.READ)
			expect(findChat(sql, [ANN])?.row.unreadCount).toBe(2)
			bus.ingest(sql, bus.flush(() => bus.emit('messages.update', [receiptUpdate(keyOf('B'), Status.PLAYED, 12)])))
			expect(findChat(sql, [ANN])?.row.unreadCount).toBe(1)
			bus.ingest(sql, bus.flush(() => bus.emit('messages.update', [receiptUpdate(keyOf('C'), Status.READ, 13)])))
			expect(bus.ingest(sql, bus.flush(() => bus.emit('messages.update', [receiptUpdate(keyOf('C'), Status.PLAYED, 14)]))).rowsWritten).toBe(0)
			expect(findChat(sql, [ANN])?.row.unreadCount).toBe(0)
		}))

	it('raises a voice note we sent to PLAYED, above READ', () =>
		withStore((sql) => {
			const bus = realBuffer()
			bus.ingest(sql, bus.flush(() => bus.emit('messages.upsert', upsert(message({ id: 'S', fromMe: true, message: voice, status: Status.SERVER_ACK }))['messages.upsert'])))
			bus.ingest(sql, bus.flush(() => bus.emit('messages.update', [receiptUpdate(keyOf('S', ANN, true), Status.READ, 5), receiptUpdate(keyOf('S', ANN, true), Status.PLAYED, 6)])))
			expect(stored(sql, 'S')?.status).toBe(Status.PLAYED)
		}))
})
