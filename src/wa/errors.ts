export type SessionErrorCode = 'conflict' | 'upstream' | 'timeout'

export class SessionError extends Error {
	constructor(
		readonly code: SessionErrorCode,
		message: string,
	) {
		super(message)
	}
}

export const describeError = (err: unknown): string => (err instanceof Error ? err.message : String(err))
