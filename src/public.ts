import { CLI_BUILD, CLI_SOURCE } from './gen/cli-bundle'
import { llmsText } from './llms'

export const CLI_PATH = '/wa.mjs'
export const LLMS_PATHS: readonly string[] = ['/llms.txt', '/llm.txt'] // the owner wrote the second spelling
export const BUILD_HEADER = 'Wa-Cli-Build'

const COMMON = { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, no-cache' } // no-cache: a client may keep it and must revalidate

/** An answer to `If-None-Match` when it names the tag, in any of the forms a client or a cache sends it. */
const matches = (header: string | null, etag: string): boolean => header !== null && header.split(',').some((tag) => tag.trim().replace(/^W\//, '') === etag)

/** A tag for a document that changes with the origin and the wording: a non-cryptographic hash is enough, since the tag only decides whether a client's copy is current. */
function fnv1a(text: string): string {
	let hash = 0x811c9dc5
	for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193)
	return (hash >>> 0).toString(16).padStart(8, '0')
}

function served(request: Request, body: string, type: string, etag: string, extra: Record<string, string> = {}): Response {
	const headers = { ...COMMON, ...extra, 'Content-Type': type, ETag: etag }
	if (matches(request.headers.get('If-None-Match'), etag)) return new Response(null, { status: 304, headers })
	return new Response(request.method === 'HEAD' ? null : body, { headers })
}

/**
 * The three paths that answer without a token. Nothing here reads the Authorization header, a cookie or the environment, so the answer
 * is the same for every caller and holds nothing about any account. Returns null for any other request.
 */
export function servePublic(request: Request, pathname: string): Response | null {
	if (request.method !== 'GET' && request.method !== 'HEAD') return null
	if (pathname === CLI_PATH) return served(request, CLI_SOURCE, 'text/javascript; charset=utf-8', `"${CLI_BUILD}"`, { 'Content-Disposition': 'attachment; filename="wa.mjs"' })
	if (LLMS_PATHS.includes(pathname)) {
		const origin = new URL(request.url).origin
		const body = llmsText(origin, CLI_BUILD)
		return served(request, body, 'text/plain; charset=utf-8', `"${fnv1a(body)}"`)
	}
	return null
}
