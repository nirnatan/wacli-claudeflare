import { DisconnectReason } from 'baileys'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { countUndecrypted } from '../src/wa/intake'
import type { AuthStore } from '../src/wa/auth-store'
import type { SocketContext, SocketHooks } from '../src/wa/connection'
import { SETTLE_MS } from '../src/wa/connection'
import { CONNECT_WAIT_MS, Session } from '../src/wa/session'
import type { SessionReport } from '../src/wa/session'
import { message, StubType, upsert } from './fixtures/events'
import { FakeWhatsApp } from './fake-whatsapp'
import { flush, JID, linkedCreds, withStore } from './helpers'

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
})

const hooks = () => ({ open: vi.fn(), flag: vi.fn(), beforeEnd: vi.fn() }) satisfies SocketHooks
type Hooks = ReturnType<typeof hooks>

const withPaired = <T>(attach: () => Hooks, body: (s: { session: Session<Hooks>; wa: FakeWhatsApp; reports: SessionReport[]; attach: ReturnType<typeof vi.fn>; auth: AuthStore }) => Promise<T>) =>
	withStore((auth) => {
		auth.saveCreds(linkedCreds())
		auth.saveState({ kind: 'paired', jid: JID, pairedAt: 1 })
		const wa = new FakeWhatsApp()
		const reports: SessionReport[] = []
		const attached = vi.fn(attach)
		return body({ session: new Session(auth, wa.createSocket, (report) => reports.push(report), attached), wa, reports, attach: attached, auth })
	})

describe('the hooks of a connection', () => {
	it('attaches once per socket, with the socket, the creds and its logger\'s tally, before anything else can touch it, and resolves the run to what it attached', () =>
		withPaired(hooks, async ({ session, wa, attach, auth }) => {
			const opened = session.openForRun('alarm')
			await flush()
			expect(attach).toHaveBeenCalledTimes(1)
			expect(attach).toHaveBeenCalledWith(wa.last, { creds: expect.objectContaining({ me: { id: JID } }), saveCreds: expect.any(Function), openedBy: 'alarm', logged: wa.last.logged })
			const [, context] = attach.mock.calls[0] as [unknown, SocketContext]
			context.creds.appStateOwed = 2
			context.saveCreds()
			expect(auth.loadCreds()).toMatchObject({ me: { id: JID }, appStateOwed: 2 }) // the socket's own creds object, written now
			wa.last.open()
			expect(await opened).toBe(attach.mock.results[0]?.value)
		}))

	it('tells the hooks about the flag, and about the end before it ends the socket', () => {
		const mine = hooks()
		return withPaired(
			() => mine,
			async ({ session, wa }) => {
				const order: string[] = []
				const opened = session.openForRun('alarm')
				await flush()
				mine.beforeEnd.mockImplementation(() => order.push(`beforeEnd, closed: ${wa.last.closed}`))
				wa.last.open()
				await opened
				wa.last.ev.emit('connection.update', { receivedPendingNotifications: false })
				expect(mine.flag).not.toHaveBeenCalled() // Baileys announces `false` when it connects
				wa.last.queueSent()
				expect(mine.flag).toHaveBeenCalledTimes(1)
				session.concludeRun(mine)
				expect(order).toEqual(['beforeEnd, closed: false'])
				expect(wa.last.closed).toBe(true)
			},
		)
	})

	it('goes on ending the socket when a hook throws at the end', () => {
		const mine = hooks()
		mine.beforeEnd.mockImplementation(() => {
			throw new Error('flush failed')
		})
		return withPaired(
			() => mine,
			async ({ session, wa }) => {
				const opened = session.openForRun('alarm')
				await flush()
				wa.last.open()
				await opened
				session.concludeRun(mine)
				expect(wa.last.calls).toContain('end')
			},
		)
	})
})

describe('a managed connection', () => {
	it('has no settle timer, and the run ends it as cancelled: the run, not the connection, says why it stopped', () =>
		withPaired(hooks, async ({ session, wa, reports }) => {
			const opened = session.openForRun('command')
			await flush()
			wa.last.open()
			const intake = await opened
			await vi.advanceTimersByTimeAsync(SETTLE_MS * 4)
			expect(wa.last.closed).toBe(false)
			session.concludeRun(intake!)
			await flush()
			expect(wa.last.closed).toBe(true)
			expect(reports).toEqual([expect.objectContaining({ type: 'ended', openedBy: 'command', ending: 'cancelled', message: 'ended by its caller' })])
		}))

	it('takes over a connection that was already open, whose settle timer would have ended it', () =>
		withPaired(hooks, async ({ session, wa, reports }) => {
			const status = session.status({ connect: true })
			await flush()
			wa.last.open()
			await status
			const joined = await session.openForRun('command')
			expect(joined).toBeDefined()
			await vi.advanceTimersByTimeAsync(SETTLE_MS * 2)
			expect(wa.sockets).toHaveLength(1)
			expect(wa.last.closed).toBe(false)
			expect(reports).toEqual([])
			session.concludeRun(joined!)
			expect(reports).toEqual([expect.objectContaining({ openedBy: 'status', ending: 'cancelled' })]) // the attempt keeps the name of what opened it
		}))

	it('stores no credentials that arrive after the run ended the connection', () =>
		withStore((auth) => {
			auth.saveCreds(linkedCreds())
			auth.saveState({ kind: 'paired', jid: JID, pairedAt: 1 })
			const wa = new FakeWhatsApp()
			const session = new Session(auth, wa.createSocket, () => {}, hooks)
			return (async () => {
				const opened = session.openForRun('alarm')
				await flush()
				wa.last.open()
				session.concludeRun((await opened)!)
				wa.last.ev.emit('creds.update', { platform: 'changed-after-the-end' }) // Baileys can still emit while its socket closes
				expect(auth.loadCreds()?.platform).not.toBe('changed-after-the-end')
			})()
		}))

	it('ends only the connection the intake belongs to', () =>
		withPaired(hooks, async ({ session, wa, reports }) => {
			session.concludeRun(hooks()) // nothing open
			const opened = session.openForRun('alarm')
			await flush()
			wa.last.open()
			await opened
			session.concludeRun(hooks()) // another socket's
			expect(wa.last.closed).toBe(false)
			expect(reports).toEqual([])
		}))

	it('reports false when it cannot open, and attaches nothing when no socket was built', () =>
		withPaired(hooks, async ({ session, wa, attach }) => {
			const opened = session.openForRun('alarm')
			await flush()
			await vi.advanceTimersByTimeAsync(CONNECT_WAIT_MS)
			expect(await opened).toBeUndefined()
			expect(attach).toHaveBeenCalledTimes(1)
			wa.fetchVersion = () => Promise.reject(new Error('down'))
			expect(await Promise.all([session.openForRun('alarm'), vi.advanceTimersByTimeAsync(1)]).then(([intake]) => intake)).toBeUndefined()
			expect(attach).toHaveBeenCalledTimes(1)
		}))
})

describe('hooks that go wrong', () => {
	it('fail the connection when they cannot attach: a socket that cannot store must not receive', () =>
		withPaired(
			() => {
				throw new Error('no handler')
			},
			async ({ session, wa, reports }) => {
				expect(await session.openForRun('alarm')).toBeUndefined()
				expect(reports).toEqual([expect.objectContaining({ ending: 'failed', message: expect.stringContaining('no handler') })])
				expect(wa.last.closed).toBe(true)
			},
		))
})

describe('countUndecrypted', () => {
	it('counts the CIPHERTEXT stubs of live messages and of a history set', () => {
		const stub = (id: string) => message({ id, stub: StubType.CIPHERTEXT })
		const live = upsert(stub('A'), message({ id: 'B', text: 'fine' }), stub('C'))
		expect(countUndecrypted(live)).toBe(2)
		expect(countUndecrypted({ 'messaging-history.set': { chats: [], contacts: [], messages: [stub('D')], isLatest: true } })).toBe(1)
		expect(countUndecrypted({})).toBe(0)
	})

	it('reads a malformed map as 0 instead of throwing, since ingest counts it', () => {
		expect(countUndecrypted({ 'messages.upsert': { messages: 5 as never, type: 'notify' } })).toBe(0)
		expect(DisconnectReason.loggedOut).toBeTypeOf('number')
	})
})
