import { DurableObject } from 'cloudflare:workers'
import { executeInMode, ForbiddenError, ParamsError } from './commands/define'
import type { CommandContext } from './commands/define'
import { commandNamed } from './commands/registry'
import type { CommandName, CommandOutput, CommandResult } from './commands/registry'
import { parseServiceMode } from './service-mode'
import type { ServiceMode } from './service-mode'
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
	mode: ServiceMode // read from the deploy setting once; tests switch it
	commandFor: typeof commandNamed = commandNamed // tests swap in a command the registry does not hold

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env)
		this.mode = parseServiceMode(env.SERVICE_MODE)
		this.session = new Session(new AuthStore(ctx.storage), (auth, signal) => this.createSocket(auth, signal))
	}

	handshake(): Promise<HandshakeResult> {
		return probeHandshake(HANDSHAKE_TIMEOUT_MS, this.createSocket)
	}

	async execute<N extends CommandName>(name: N, params: unknown): Promise<CommandResult<N>> {
		try {
			const value: CommandOutput<N> = await executeInMode(this.mode, this.commandFor(name), this, params)
			return { ok: true, value }
		} catch (err) {
			if (err instanceof ForbiddenError) return { ok: false, code: 'forbidden', error: err.message }
			if (err instanceof ParamsError) return { ok: false, code: 'params', error: err.message }
			if (err instanceof SessionError) return { ok: false, code: err.code, error: err.message }
			console.error('command failed', name, describeError(err))
			return { ok: false, code: 'internal', error: 'internal error' }
		}
	}
}
