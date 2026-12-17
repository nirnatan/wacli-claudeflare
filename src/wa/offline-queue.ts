import { getAllBinaryNodeChildren } from 'baileys'
import type { BinaryNode } from 'baileys'

/**
 * WhatsApp sends the offline queue one batch per `<ib><offline_batch count="100"/></ib>` and holds the rest, live stanzas and the end marker included,
 * until it is asked again; WA Web (`WAWebOfflineHandler`) asks for the next batch 100 ms after the last offline stanza of a batch, until `<ib><offline/>`.
 * Baileys 7.0.0-rc14 asks once, on `offline_preview` (`Socket/socket.js` about 805-812), so a queue over 100 never ends and never sends the flag.
 * Upstream fixed it after rc14 (WhiskeySockets/Baileys#3014, merged 2026-12-07, in no release yet), with these numbers.
 */
export const OFFLINE_BATCH = { size: 100, quietMs: 100 } as const

/** What one socket saw of its offline queue, for the `sync` line: compare `stanzas` with `ib.offline_preview.attrs.count`. */
export interface OfflineReport {
	stanzas: number // stanzas WhatsApp marked `offline`
	requests: number // batch requests the service sent after Baileys' first
}

const batchRequest = (): BinaryNode => ({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: String(OFFLINE_BATCH.size) } }] })

/** The service's half of the catch-up: it counts what Baileys' frame decoder hands over and asks for the next batch on a run's look, as WA Web does. */
export class OfflineCatchUp {
	stanzas = 0
	requests = 0
	lastAt: number | null = null // the last offline stanza or batch request: the queue is still moving
	#active = false // from `offline_preview` to `offline`
	#sinceRequest = 0
	#lastStanzaAt = 0
	readonly #send: (node: BinaryNode) => Promise<void>

	constructor(send: (node: BinaryNode) => Promise<void>) {
		this.#send = send
	}

	/** Runs inside Baileys' frame decoder, before its own handlers, so it must never throw. */
	see(frame: BinaryNode | Uint8Array): void {
		try {
			if (frame instanceof Uint8Array) return
			if (frame.tag === 'ib') {
				const first = getAllBinaryNodeChildren(frame)[0]?.tag // Baileys dispatches `CB:ib,,<tag>` on the first child only
				if (first === 'offline_preview') {
					this.#active = true // Baileys' own handler sends the first request
					this.#sinceRequest = 0
				} else if (first === 'offline') this.#active = false
				return
			}
			if (frame.attrs.offline === undefined) return
			const now = Date.now()
			this.stanzas++
			this.lastAt = now
			if (!this.#active) return
			this.#sinceRequest++
			this.#lastStanzaAt = now
		} catch {} // what it cannot read it leaves uncounted
	}

	/** Asks for the next batch once the current one has stopped arriving. A request that fails to send is asked again on a later look. */
	continue(now: number): void {
		if (!this.#active || this.#sinceRequest === 0 || now - this.#lastStanzaAt < OFFLINE_BATCH.quietMs) return
		this.#sinceRequest = 0
		this.requests++
		this.lastAt = now
		this.#send(batchRequest()).catch(() => {
			this.#sinceRequest ||= 1
		})
	}

	report(): OfflineReport {
		return { stanzas: this.stanzas, requests: this.requests }
	}
}
