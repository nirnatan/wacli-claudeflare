import { describe, expect, it } from 'vitest'
import { decodeState, encodeState, transition } from '../src/wa/session-state'
import type { SessionEvent, SessionState } from '../src/wa/session-state'

const unpaired: SessionState = { kind: 'unpaired' }
const pairing: SessionState = { kind: 'pairing', method: 'qr', startedAt: 10 }
const linking: SessionState = { kind: 'pairing', method: 'qr', startedAt: 10, jid: '1555@s.whatsapp.net' }
const paired: SessionState = { kind: 'paired', jid: '1555@s.whatsapp.net', pairedAt: 20 }
const revoked: SessionState = { kind: 'revoked', reason: 'device removed', revokedAt: 30 }

const events: Record<SessionEvent['type'], SessionEvent> = {
	pairing_started: { type: 'pairing_started', method: 'code', at: 1 },
	accepted: { type: 'accepted', jid: '1555@s.whatsapp.net' },
	paired: { type: 'paired', jid: '1666@s.whatsapp.net', at: 2 },
	pairing_failed: { type: 'pairing_failed' },
	logged_out: { type: 'logged_out', reason: 'logged out', at: 4 },
	logout_completed: { type: 'logout_completed' },
}

describe('transition', () => {
	it('starts pairing from unpaired', () => {
		expect(transition(unpaired, events.pairing_started)).toEqual({ kind: 'pairing', method: 'code', startedAt: 1 })
	})

	it('records the account once pairing succeeds', () => {
		expect(transition(pairing, events.paired)).toEqual({ kind: 'paired', jid: '1666@s.whatsapp.net', pairedAt: 2 })
	})

	it('returns to unpaired when pairing fails', () => {
		expect(transition(pairing, events.pairing_failed)).toEqual(unpaired)
	})

	it('records the linked account when the phone accepts', () => {
		expect(transition(pairing, events.accepted)).toEqual(linking)
	})

	it('never returns a linked device to unpaired through a pairing failure', () => {
		expect(transition(linking, events.pairing_failed)).toBe(linking)
	})

	it('marks the session revoked when WhatsApp logs the device out, from pairing or paired', () => {
		const expected = { kind: 'revoked', reason: 'logged out', revokedAt: 4 }
		expect(transition(paired, events.logged_out)).toEqual(expected)
		expect(transition(pairing, events.logged_out)).toEqual(expected)
	})

	it('returns to unpaired after a local logout from every state', () => {
		for (const state of [unpaired, pairing, paired, revoked]) {
			expect(transition(state, events.logout_completed)).toEqual(unpaired)
		}
	})

	it.each([
		['pairing_started', [pairing, paired, revoked]],
		['accepted', [unpaired, paired, revoked]],
		['paired', [unpaired, paired, revoked]],
		['pairing_failed', [unpaired, paired, revoked]],
		['logged_out', [unpaired, revoked]],
	] as const)('ignores %s where it does not apply', (type, states) => {
		for (const state of states) expect(transition(state, events[type])).toBe(state)
	})
})

describe('state encoding', () => {
	it.each([unpaired, pairing, linking, paired, revoked])('round-trips %j', (state) => {
		expect(decodeState(encodeState(state))).toEqual(state)
	})

	it('decodes damaged rows to unpaired', () => {
		expect(decodeState({ state: 'paired', detail: '{"jid":1}' })).toEqual(unpaired)
		expect(decodeState({ state: 'paired', detail: 'not json' })).toEqual(unpaired)
		expect(decodeState({ state: 'mystery', detail: null })).toEqual(unpaired)
		expect(decodeState({ state: 'paired', detail: '7' })).toEqual(unpaired) // valid JSON that is not an object
	})
})
