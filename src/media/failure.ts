import { CommandError } from '../commands/define'
import type { MediaFailure } from '../log'
import { SessionError } from '../wa/errors'

/** Every way a download stops short, as an error: the stream, the request to the CDN and the limits all throw it. */
export class MediaError extends Error {
	constructor(readonly code: MediaFailure) {
		super(code)
	}
}

/** For each failure, what the caller is told and the fixed words of the `media` line. Never what a dependency or the sender wrote. */
const FAILURES = {
	media_mac: { code: 'upstream', message: 'the file WhatsApp sent did not pass its integrity check, so it was not returned', line: 'the file did not pass its integrity check' },
	not_found: { code: 'not_found', message: 'WhatsApp no longer has this file', line: 'WhatsApp no longer has the file' },
	upstream: { code: 'upstream', message: 'WhatsApp could not send this file', line: 'WhatsApp could not send the file' },
	timeout: { code: 'timeout', message: 'WhatsApp did not send the file in time', line: 'WhatsApp did not send the file in time' },
	too_large: { code: 'params', message: 'this file is larger than the service downloads', line: 'this file is larger than the service downloads' },
	aborted: { code: 'upstream', message: 'the download was cancelled', line: 'the reader went away before the end' },
} as const satisfies Record<MediaFailure, { code: 'params' | 'not_found' | 'upstream' | 'timeout'; message: string; line: string }>

export const lineText = (failure: MediaFailure): string => FAILURES[failure].line

/** What a caller is told when a download failed before it had a byte to take. */
export function refusalOf(failure: MediaFailure): CommandError | SessionError {
	const { code, message } = FAILURES[failure]
	return code === 'params' || code === 'not_found' ? new CommandError(code, message) : new SessionError(code, message)
}
