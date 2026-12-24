import { DurableObject } from 'cloudflare:workers'
import { ensureApiKeysTable, keyGrants } from './api-key'
import type { DeploymentAuth } from './deployment-auth'
import { Downloads } from './media/downloads'
import { checkPassword, ensurePageAuthTable, pagesGrant } from './page-auth'
import type { PasswordCheck } from './page-auth'
import { Throttle } from './throttle'
import { Sql } from './db/sql'
import { ensureStoreSchema } from './store/schema'
import { CommandError } from './commands/define'
import { commandNamed } from './commands/registry'
import type { CommandName, CommandOutput, CommandResult } from './commands/registry'
import { commandLine, connectLine, log, pairingKeyLine, protobufLine, sessionLog } from './log'
import { secretsOf } from './auth'
import { ModeStore } from './mode-store'
import type { ServiceMode } from './mode-store'
import { callerOf } from './scopes'
import type { Caller } from './scopes'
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
import { Sender } from './wa/sender'
import { storedMessage } from './wa/stored-message'
import { frames } from './wa/ws-shim'
import { ensureSendTables } from './send-policy'
import type { Intake } from './wa/intake'
import { SyncRunner } from './wa/sync'
import { GroupFetchStore } from './wa/group-fetch'
import { syncInterval, SyncIntervalStore } from './wa/sync-interval'
import { SyncStateStore } from './wa/sync-state'
import { QuietHoursStore } from './wa/quiet-hours'
import { rowsBudget } from './wa/budget'
import type { CreateSocket } from './wa/socket-options'

const HANDSHAKE_TIMEOUT_MS = 25_000
export type HandshakeReport = HandshakeResult & { pairingKey: PairingKeyCheck; protobufLongString: ProtobufCheck }

const HANDSHAKE_ENDING = { version: 'failed', socket: 'failed', closed: 'closed', timeout: 'timeout' } as const satisfies Record<string, ConnectEnding>

export class Account extends DurableObject<Env> {
	readonly session: Session<Intake>
	readonly sync: SyncRunner
	readonly sql: Sql
	readonly throttle = new Throttle() // password attempts, in memory
	readonly ready: Promise<void> // the object has recorded a run its last instance did not finish, and set its alarm
	createSocket: CreateSocket // tests swap in a fake
	readonly downloads = new Downloads()
	readonly sender: Sender
	readonly modes: ModeStore
	readonly getMessage: ReturnType<typeof storedMessage> // answers a recipient's retry request, only while sending is on
	readonly name: string // set by getByName, which every caller uses; test/log.test.ts proves it

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env)
		installBufferShim() // before anything can encode a protobuf: ingest's `raw`, and Baileys' own messages. The edge has workerd's bug (probe, 2026-12-14)
		this.name = ctx.id.name ?? 'unnamed'
		const sql = new Sql(ctx.storage)
		this.sql = sql
		ensureStoreSchema(sql)
		this.modes = new ModeStore(sql)
		ensureApiKeysTable(sql)
		ensureSendTables(sql)
		this.getMessage = storedMessage(sql, () => this.modes.mode === 'read-send')
		this.createSocket = (auth, signal) => createWaSocket(auth, signal, { getMessage: this.getMessage })
		ensurePageAuthTable(sql)
		const write = sessionLog(this.name)
		this.session = new Session(
			new AuthStore(sql),
			(auth, signal) => this.createSocket(auth, signal),
			(report) => {
				write(report)
				if (report.type === 'ended') this.sync.connectionEnded(report)
			},
			(socket, context) => this.sync.attach(socket, context), // every socket stores what it receives, whoever opened it
		)
		this.sync = new SyncRunner({ account: this.name, sql, state: new SyncStateStore(sql), groups: new GroupFetchStore(sql), session: this.session, interval: new SyncIntervalStore(sql, syncInterval(env)), quiet: new QuietHoursStore(sql), budget: rowsBudget(env) })
		this.sender = new Sender({ session: this.session, sync: this.sync, frames: () => frames.written })
		this.session.watch(() => void this.sync.ensureScheduled()) // paired, logged out or revoked: the alarm follows
		this.session.onLinked(() => void this.sync.run('pairing')) // the connection pairing opened receives the history, as the first sync
		this.ready = ctx.blockConcurrencyWhile(async () => {
			this.sync.recover() // a run the last instance did not finish
			await this.sync.ensureScheduled()
		})
	}

	get mode(): ServiceMode {
		return this.modes.mode
	}

	/** The scheduled sync; its run writes the `sync` line, with how late the alarm fired. It throws only when the next alarm could not be set: the fired alarm is spent, so only Cloudflare's retry (up to 6 times) wakes the object again. */
	async alarm(): Promise<void> {
		await this.sync.run('alarm')
		if (!(await this.sync.ensureScheduled())) throw new Error('the next alarm could not be set')
	}

	async handshake(): Promise<HandshakeReport> {
		const result = await probeHandshake(HANDSHAKE_TIMEOUT_MS, this.createSocket)
		const ending = result.ok ? 'cancelled' : HANDSHAKE_ENDING[result.stage] // the probe ends its own socket
		log(connectLine(this.name, { type: 'ended', openedBy: 'handshake', ending, durationMs: result.ms, message: result.ok ? 'pairing ref received' : result.error }))
		const pairingKey = await checkPairingKey()
		log(pairingKeyLine(this.name, pairingKey))
		const protobufLongString = checkProtobufLongString()
		log(protobufLine(this.name, protobufLongString))
		return { ...result, pairingKey, protobufLongString }
	}

	/** The gateway's question about the generated keys and how the pages sign in. Not a command: every key-shaped bearer and every page request asks, and a command writes a log line each time. */
	async deploymentAuth(): Promise<DeploymentAuth> {
		return { keys: keyGrants(this.sql), pages: await pagesGrant(this.sql, secretsOf(this.env).api) }
	}

	/** The pages' password sign-in once a password is stored. Not a command, for the same reason; its throttle lives here. */
	signIn(password: unknown): Promise<PasswordCheck> {
		return checkPassword(this.sql, this.throttle, typeof password === 'string' ? password : '', Date.now(), secretsOf(this.env).api) // RPC checks no type
	}

	async execute<N extends CommandName>(name: N, params: unknown, caller: Caller): Promise<CommandResult<N>> {
		const startedAt = Date.now()
		await this.sync.ensureScheduled() // every request checks the alarm, so one that could not be set is set by the next wake
		let result: CommandResult<N>
		let cause: string | undefined // the real message of an unexpected throw, which the caller never sees
		try {
			const { scopes, keyId, viaMcp } = callerOf(caller) // RPC checks no type, so anything but a list of scopes carries nothing
			const context = { session: this.session, modes: this.modes, sync: this.sync, sql: this.sql, account: this.name, downloads: this.downloads, viaMcp, throttle: this.throttle, apiToken: secretsOf(this.env).api, scopes: new Set(scopes), keyId, send: this.sender }
			const value: CommandOutput<N> = await commandNamed(name).execute(context, params)
			result = { ok: true, value }
		} catch (err) {
			if (err instanceof CommandError || err instanceof SessionError) {
				const retryAfterSeconds = err instanceof CommandError ? err.retryAfterSeconds : undefined
				result = { ok: false, code: err.code, error: err.message, ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }) }
			} else {
				result = { ok: false, code: 'internal', error: 'internal error' }
				cause = describeError(err)
			}
		}
		const label = typeof name === 'string' ? name : `<${typeof name}>` // RPC does not check the type of what a caller sends
		log(commandLine(this.name, label, Date.now() - startedAt, result.ok ? undefined : { code: result.code, message: cause ?? result.error }))
		return result
	}
}
