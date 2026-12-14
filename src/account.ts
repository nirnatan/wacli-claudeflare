import { DurableObject } from 'cloudflare:workers'
import { Sql } from './db/sql'
import { ensureStoreSchema } from './store/schema'
import { CommandError } from './commands/define'
import type { CommandContext } from './commands/define'
import { commandNamed } from './commands/registry'
import type { CommandName, CommandOutput, CommandResult } from './commands/registry'
import { commandLine, connectLine, log, pairingKeyLine, protobufLine, sessionLog } from './log'
import { readServiceMode } from './service-mode'
import type { ServiceMode } from './service-mode'
import type { ConnectEnding } from './wa/connection'
import { probeHandshake } from './wa/handshake'
import type { HandshakeResult } from './wa/handshake'
import { AuthStore } from './wa/auth-store'
import { installBufferShim } from './wa/buffer-shim'
import { describeError, SessionError } from './wa/errors'
import { checkPairingKey } from './wa/pairing-key-check'
import type { PairingKeyCheck } from './wa/pairing-key-check'
import { checkProtobufLongString } from './wa/protobuf-check'
import type { ProtobufCheck } from './wa/protobuf-check'
import { Session } from './wa/session'
import { createWaSocket } from './wa/socket-options'
import type { CreateSocket } from './wa/socket-options'

const HANDSHAKE_TIMEOUT_MS = 25_000
export type HandshakeReport = HandshakeResult & { pairingKey: PairingKeyCheck; protobufLongString: ProtobufCheck }

const HANDSHAKE_ENDING = { version: 'failed', socket: 'failed', closed: 'closed', timeout: 'timeout' } as const satisfies Record<string, ConnectEnding>

export class Account extends DurableObject<Env> implements CommandContext {
	readonly session: Session
	createSocket: CreateSocket = createWaSocket // tests swap in a fake
	readonly mode: ServiceMode
	readonly #account: string // set by getByName, which every caller uses; test/log.test.ts proves it

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env)
		installBufferShim() // before anything can encode a protobuf: ingest's `raw`, and Baileys' own messages. The edge has workerd's bug (probe, 2026-12-14)
		this.mode = readServiceMode(env).mode
		this.#account = ctx.id.name ?? 'unnamed'
		const sql = new Sql(ctx.storage)
		ensureStoreSchema(sql)
		this.session = new Session(new AuthStore(sql), (auth, signal) => this.createSocket(auth, signal), sessionLog(this.#account))
	}

	async handshake(): Promise<HandshakeReport> {
		const result = await probeHandshake(HANDSHAKE_TIMEOUT_MS, this.createSocket)
		const ending = result.ok ? 'cancelled' : HANDSHAKE_ENDING[result.stage] // the probe ends its own socket
		log(connectLine(this.#account, { type: 'ended', openedBy: 'handshake', ending, durationMs: result.ms, message: result.ok ? 'pairing ref received' : result.error }))
		const pairingKey = await checkPairingKey()
		log(pairingKeyLine(this.#account, pairingKey))
		const protobufLongString = checkProtobufLongString()
		log(protobufLine(this.#account, protobufLongString))
		return { ...result, pairingKey, protobufLongString }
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
		const label = typeof name === 'string' ? name : `<${typeof name}>` // RPC does not check the type of what a caller sends
		log(commandLine(this.#account, label, Date.now() - startedAt, result.ok ? undefined : { code: result.code, message: cause ?? result.error }))
		return result
	}
}
