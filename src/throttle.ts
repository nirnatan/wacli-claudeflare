export const FREE_ATTEMPTS = 5
export const MAX_WAIT_MS = 30_000

const delayAfter = (attempts: number): number => (attempts < FREE_ATTEMPTS ? 0 : Math.min(MAX_WAIT_MS, 1000 * 2 ** (attempts - FREE_ATTEMPTS)))

/**
 * One counter for every password attempt on the object, kept in memory so a stranger costs no rows. An attempt is counted when it starts, as a failure, and a success undoes
 * the count: attempts that arrive together cannot all slip in before the first one fails. The first FREE_ATTEMPTS are free, each later one waits twice as long as the one
 * before, up to MAX_WAIT_MS. An attempt refused for waiting is not counted, so the wait never grows past MAX_WAIT_MS however many arrive.
 */
export class Throttle {
	#attempts = 0
	#until = 0

	/** Seconds to wait before trying, or 0 when the attempt may go ahead (and is counted). */
	begin(now: number): number {
		if (now < this.#until) return Math.ceil((this.#until - now) / 1000)
		this.#attempts += 1
		this.#until = now + delayAfter(this.#attempts)
		return 0
	}

	succeed(): void {
		this.#attempts = 0
		this.#until = 0
	}
}
