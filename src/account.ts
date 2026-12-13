import { DurableObject } from 'cloudflare:workers'
import { probeHandshake } from './wa/handshake'
import type { HandshakeResult } from './wa/handshake'

const HANDSHAKE_TIMEOUT_MS = 25_000

export class Account extends DurableObject<Env> {
	handshake(): Promise<HandshakeResult> {
		return probeHandshake(HANDSHAKE_TIMEOUT_MS)
	}
}
