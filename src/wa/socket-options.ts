import { fetchLatestWaWebVersion } from 'baileys'
import type makeWASocket from 'baileys'

export type WaVersion = [number, number, number]

export type BaileysLogger = NonNullable<Parameters<typeof makeWASocket>[0]['logger']>

export const silentLogger: BaileysLogger = {
	level: 'silent',
	child: () => silentLogger,
	trace() {},
	debug() {},
	info() {},
	warn() {},
	error() {},
}

export const describeError = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export async function fetchWaVersion(): Promise<{ ok: true; version: WaVersion } | { ok: false; error: string }> {
	try {
		const latest = await fetchLatestWaWebVersion({})
		if (latest.error !== undefined) return { ok: false, error: describeError(latest.error) }
		return { ok: true, version: latest.version }
	} catch (err) {
		return { ok: false, error: describeError(err) }
	}
}
