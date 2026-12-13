import { DurableObject } from 'cloudflare:workers'
import { ParamsError } from './commands/define'
import type { CommandContext } from './commands/define'
import { findCommand } from './commands/registry'
import { probeHandshake } from './wa/handshake'
import type { HandshakeResult } from './wa/handshake'
import { AuthStore } from './wa/auth-store'
import { SessionError } from './wa/errors'
import type { SessionErrorCode } from './wa/errors'
import { Session } from './wa/session'

const HANDSHAKE_TIMEOUT_MS = 25_000

export interface CommandOutcome {
	status: number
	json: string // serialised here because RPC has no type for an arbitrary command result
}

const HTTP_STATUS: Record<SessionErrorCode, number> = { conflict: 409, upstream: 502, timeout: 504 }

const failure = (status: number, error: string): CommandOutcome => ({ status, json: JSON.stringify({ error }) })

export class Account extends DurableObject<Env> implements CommandContext {
	readonly session: Session

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env)
		this.session = new Session(new AuthStore(ctx.storage))
	}

	handshake(): Promise<HandshakeResult> {
		return probeHandshake(HANDSHAKE_TIMEOUT_MS)
	}

	async execute(name: string, params: unknown): Promise<CommandOutcome> {
		const command = findCommand(name)
		if (!command) return failure(404, 'not found')
		try {
			return { status: 200, json: JSON.stringify(await command.execute(this, params)) }
		} catch (err) {
			if (err instanceof ParamsError) return failure(400, err.message)
			if (err instanceof SessionError) return failure(HTTP_STATUS[err.code], err.message)
			console.error('command failed', name, err instanceof Error ? err.message : 'unknown error')
			return failure(500, 'internal error')
		}
	}
}
