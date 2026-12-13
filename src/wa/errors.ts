export type SessionErrorCode = 'conflict' | 'upstream' | 'timeout'

export class SessionError extends Error {
	constructor(
		readonly code: SessionErrorCode,
		message: string,
	) {
		super(message)
	}
}

const hasMessage = (err: unknown): err is { message: string } => typeof err === 'object' && err !== null && typeof (err as { message?: unknown }).message === 'string'

export const describeError = (err: unknown): string => (hasMessage(err) ? err.message : String(err)) // Baileys reports some failures as plain objects with a message
