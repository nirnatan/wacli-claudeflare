import type { CommandFailureCode } from './commands/define'

export const ACCOUNT_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/
export const HTTP_STATUS: Record<CommandFailureCode, number> = { params: 400, conflict: 409, upstream: 502, timeout: 504, internal: 500 }

const encoder = new TextEncoder()

async function digest(value: string): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))
}

// Hashing first makes both inputs the same length, so the comparison leaks nothing about the token.
export async function tokenMatches(presented: string, expected: string): Promise<boolean> {
	const [a, b] = await Promise.all([digest(presented), digest(expected)])
	return crypto.subtle.timingSafeEqual(a, b)
}
