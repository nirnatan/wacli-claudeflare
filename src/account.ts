import { DurableObject } from 'cloudflare:workers'
import { CommandError } from './commands/define'
import type { CommandContext } from './commands/define'
import { commandNamed } from './commands/registry'
import type { CommandName, CommandOutput, CommandResult } from './commands/registry'
import { log, logConnect } from './log'
import type { ConnectEnding } from './log'
import { readServiceMode } from './service-mode'
import type { ServiceMode } from './service-mode'
import { probeHandshake } from './wa/handshake'
import type { HandshakeResult } from './wa/handshake'
import { AuthStore } from './wa/auth-store'
import { describeError, SessionError } from './wa/errors'
import { Session } from './wa/session'
import { createWaSocket } from './wa/socket-options'
import type { CreateSocket } from './wa/socket-options'

const HANDSHAKE_TIMEOUT_MS = 25_000
const HANDSHAKE_ENDING = { version: 'failed', socket: 'failed', closed: 'closed', timeout: 'cancelled' } as const satisfies Record<string, ConnectEnding>

export class Account extends DurableObject<Env> implements CommandContext {
	readonly session: Session
	createSocket: CreateSocket = createWaSocket // tests swap in a fake
	readonly mode: ServiceMode
	readonly #account: string // set by getByName, which every caller uses; test/log.test.ts proves it

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env)
		this.mode = readServiceMode(env).mode
		this.#account = ctx.id.name ?? 'unnamed'
		this.session = new Session(new AuthStore(ctx.storage), (auth, signal) => this.createSocket(auth, signal), this.#account)
	}

	async handshake(): Promise<HandshakeResult> {
		const result = await probeHandshake(HANDSHAKE_TIMEOUT_MS, this.createSocket)
		logConnect({
			account: this.#account,
			name: 'handshake',
			ending: result.ok ? 'cancelled' : HANDSHAKE_ENDING[result.stage], // the probe ends its own socket
			opened: result.ok,
			durationMs: result.ms,
			message: result.ok ? undefined : result.error,
		})
		return result
	}

	async execute<N extends CommandName>(name: N, params: unknown): Promise<CommandResult<N>> {
		const startedAt = Date.now()
		let result: CommandResult<N>
		let cause: string | undefined // the real message of an unexpected throw, which the caller never sees
		try {
			const value: CommandOutput<N> = await commandNamed(name).execute(this, params)
			result = { ok: true, value }
		} catch (err) {
			if (err instanceof CommandError || err instanceof SessionError) result = { ok: false, code: err.code, error: err.message }
			else {
				result = { ok: false, code: 'internal', error: 'internal error' }
				cause = describeError(err)
			}
		}
		const line = { kind: 'command', name, account: this.#account, durationMs: Date.now() - startedAt } as const
		log(result.ok ? { ...line, outcome: 'ok' } : { ...line, outcome: 'error', error: { code: result.code, message: cause ?? result.error } })
		return result
	}
}
