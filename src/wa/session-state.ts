export type SessionState =
	| { kind: 'unpaired' }
	| { kind: 'pairing'; method: 'qr' | 'code'; startedAt: number }
	| { kind: 'paired'; jid: string; pairedAt: number }
	| { kind: 'revoked'; reason: string; revokedAt: number }

export type SessionEvent =
	| { type: 'pairing_started'; method: 'qr' | 'code'; at: number }
	| { type: 'paired'; jid: string; at: number }
	| { type: 'pairing_failed'; reason: string; at: number }
	| { type: 'logged_out'; reason: string; at: number } // WhatsApp revoked the device
	| { type: 'logout_completed' } // local logout finished, auth wiped

export const UNPAIRED: SessionState = { kind: 'unpaired' }

export function transition(state: SessionState, event: SessionEvent): SessionState {
	switch (event.type) {
		case 'pairing_started':
			return state.kind === 'unpaired' ? { kind: 'pairing', method: event.method, startedAt: event.at } : state
		case 'paired':
			return state.kind === 'pairing' ? { kind: 'paired', jid: event.jid, pairedAt: event.at } : state
		case 'pairing_failed':
			return state.kind === 'pairing' ? UNPAIRED : state
		case 'logged_out':
			return state.kind === 'pairing' || state.kind === 'paired'
				? { kind: 'revoked', reason: event.reason, revokedAt: event.at }
				: state
		case 'logout_completed':
			return UNPAIRED
		default: {
			const _exhaustive: never = event
			return _exhaustive
		}
	}
}

export interface StoredState {
	state: string
	detail: string | null
}

export function encodeState(state: SessionState): StoredState {
	const { kind, ...rest } = state
	return { state: kind, detail: Object.keys(rest).length > 0 ? JSON.stringify(rest) : null }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

// Anything unrecognised decodes to unpaired, so a damaged row cannot wedge the object.
export function decodeState({ state, detail }: StoredState): SessionState {
	let fields: unknown
	try {
		fields = detail === null ? {} : JSON.parse(detail)
	} catch {
		return UNPAIRED
	}
	if (!isRecord(fields)) return UNPAIRED
	switch (state) {
		case 'pairing':
			if ((fields.method === 'qr' || fields.method === 'code') && typeof fields.startedAt === 'number') {
				return { kind: 'pairing', method: fields.method, startedAt: fields.startedAt }
			}
			return UNPAIRED
		case 'paired':
			if (typeof fields.jid === 'string' && typeof fields.pairedAt === 'number') {
				return { kind: 'paired', jid: fields.jid, pairedAt: fields.pairedAt }
			}
			return UNPAIRED
		case 'revoked':
			if (typeof fields.reason === 'string' && typeof fields.revokedAt === 'number') {
				return { kind: 'revoked', reason: fields.reason, revokedAt: fields.revokedAt }
			}
			return UNPAIRED
		default:
			return UNPAIRED
	}
}
