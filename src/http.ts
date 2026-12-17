import type { CommandFailureCode } from './commands/define'

/** Every code an API response can carry: a command's failure, or a refusal before any command ran. */
export type ApiErrorCode = CommandFailureCode | 'unauthorized' | 'not_found'

export const HTTP_STATUS: Record<ApiErrorCode, number> = {
	params: 400,
	unauthorized: 401,
	forbidden: 403,
	not_found: 404,
	conflict: 409,
	budget: 429,
	internal: 500,
	upstream: 502,
	timeout: 504,
}

/** The one error shape of every API response. */
export const errorResponse = (code: ApiErrorCode, message: string, retryAfterSeconds?: number): Response =>
	Response.json({ error: { code, message } }, { status: HTTP_STATUS[code], ...(retryAfterSeconds === undefined ? {} : { headers: { 'Retry-After': String(retryAfterSeconds) } }) })

const encoder = new TextEncoder()

export async function digest(value: string): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))
}

// Hashing first makes both inputs the same length, so the comparison leaks nothing about the token.
export async function tokenMatches(presented: string, expected: string): Promise<boolean> {
	const [a, b] = await Promise.all([digest(presented), digest(expected)])
	return crypto.subtle.timingSafeEqual(a, b)
}
