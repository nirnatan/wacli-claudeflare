import { DurableObject } from 'cloudflare:workers'
import { ParamsError } from './commands/define'
import type { CommandContext, CommandResult } from './commands/define'
import { commandNamed } from './commands/registry'
import type { CommandName } from './commands/registry'
import { probeHandshake } from './wa/handshake'
import type { HandshakeResult } from './wa/handshake'
import { AuthStore } from './wa/auth-store'
import { describeError, SessionError } from './wa/errors'
import { Session } from './wa/session'
import { createWaSocket } from './wa/socket-options'
import type { CreateSocket } from './wa/socket-options'

const HANDSHAKE_TIMEOUT_MS = 25_000

export class Account extends DurableObject<Env> implements CommandContext {
	readonly session: Session
	createSocket: CreateSocket = createWaSocket // tests swap in a fake

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env)
		this.session = new Session(new AuthStore(ctx.storage), (auth, signal) => this.createSocket(auth, signal))
	}

	handshake(): Promise<HandshakeResult> {
		return probeHandshake(HANDSHAKE_TIMEOUT_MS, this.createSocket)
	}

	async execute(name: CommandName, params: unknown): Promise<CommandResult> {
		try {
			return { ok: true, value: await commandNamed(name).execute(this, params) }
		} catch (err) {
			if (err instanceof ParamsError) return { ok: false, code: 'params', error: err.message }
			if (err instanceof SessionError) return { ok: false, code: err.code, error: err.message }
			console.error('command failed', name, describeError(err))
			return { ok: false, code: 'internal', error: 'internal error' }
		}
	}
}
