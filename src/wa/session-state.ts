import * as v from 'valibot'

const storedState = v.variant('kind', [
	v.object({ kind: v.literal('unpaired') }),
	v.object({ kind: v.literal('pairing'), method: v.picklist(['qr', 'code']), startedAt: v.number(), jid: v.optional(v.string()) }), // jid is set once the phone accepts
	v.object({ kind: v.literal('paired'), jid: v.string(), pairedAt: v.number() }),
	v.object({ kind: v.literal('revoked'), reason: v.string(), revokedAt: v.number() }),
])

export type SessionState = v.InferOutput<typeof storedState>

export type SessionEvent =
	| { type: 'pairing_started'; method: 'qr' | 'code'; at: number }
	| { type: 'accepted'; jid: string } // the phone accepted, so WhatsApp lists the device
	| { type: 'paired'; jid: string; at: number }
	| { type: 'pairing_failed' }
	| { type: 'logged_out'; reason: string; at: number } // WhatsApp revoked the device
	| { type: 'logout_completed' } // local logout finished, auth wiped

export const UNPAIRED: SessionState = { kind: 'unpaired' }

export function transition(state: SessionState, event: SessionEvent): SessionState {
	switch (event.type) {
		case 'pairing_started':
			return state.kind === 'unpaired' ? { kind: 'pairing', method: event.method, startedAt: event.at } : state
		case 'accepted':
			return state.kind === 'pairing' ? { ...state, jid: event.jid } : state
		case 'paired':
			return state.kind === 'pairing' ? { kind: 'paired', jid: event.jid, pairedAt: event.at } : state
		case 'pairing_failed':
			return state.kind === 'pairing' && state.jid === undefined ? UNPAIRED : state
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

interface StoredState {
	state: string
	detail: string | null
}

export function encodeState(state: SessionState): StoredState {
	const { kind, ...rest } = state
	return { state: kind, detail: Object.keys(rest).length > 0 ? JSON.stringify(rest) : null }
}

export function decodeState({ state, detail }: StoredState): SessionState {
	let fields: unknown
	try {
		fields = detail === null ? {} : JSON.parse(detail)
	} catch {
		return UNPAIRED
	}
	const parsed = v.safeParse(storedState, typeof fields === 'object' ? { ...fields, kind: state } : undefined)
	return parsed.success ? parsed.output : UNPAIRED // a damaged row cannot wedge the object
}
