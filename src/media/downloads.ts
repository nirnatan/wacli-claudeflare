import { CommandError } from '../commands/define'
import { MEDIA_CONCURRENT, MEDIA_RETRY_SECONDS } from './limits'

/** The downloads one object has open. Each holds a file in memory or streams it through, in the same 128 MB as a sync, so past `MEDIA_CONCURRENT` a caller is told to wait. Memory, not stored, so a restarted object starts at none. */
export class Downloads {
	#open = 0

	/** Takes a place, or says to try again; the returned function gives it back, and the download calls it once, when it ends. */
	take(): () => void {
		if (this.#open >= MEDIA_CONCURRENT) throw new CommandError('budget', 'too many files are downloading at once: try again in a few seconds', MEDIA_RETRY_SECONDS)
		this.#open++
		return () => {
			this.#open--
		}
	}
}
