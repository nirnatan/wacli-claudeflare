import { CLI_BUILD, CLI_SHA256, CLI_SOURCE } from './gen/cli-bundle'
import { llmsText } from './llms'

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

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])
const HOST_NAME = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/

/**
 * The origin llms.txt writes into the shell commands an agent runs, or null. It comes from the Host header, and the URL parser keeps
 * $ ( ) ; & ` " { } * in a host, so only a plain name passes. Plain http is kept for this machine only: elsewhere the links are https, so the
 * document never tells an agent to download code in clear, and a deployment that has no https fails the download instead.
 */
function documentOrigin(url: URL): string | null {
	if (LOOPBACK.has(url.hostname)) return url.origin
	if (!HOST_NAME.test(url.hostname)) return null
	return `https://${url.host}`
}

const BAD_HOST = 'This address cannot be written into the document. Open /llms.txt by the host name of the deployment.\n'

function served(request: Request, body: string, type: string, etag: string, extra: Record<string, string> = {}): Response {
	const headers = { ...COMMON, ...extra, 'Content-Type': type, ETag: etag }
	if (matches(request.headers.get('If-None-Match'), etag)) return new Response(null, { status: 304, headers })
	return new Response(request.method === 'HEAD' ? null : body, { headers })
}

function llms(request: Request): Response {
	const origin = documentOrigin(new URL(request.url))
	if (origin === null) return new Response(BAD_HOST, { status: 400, headers: { ...COMMON, 'Content-Type': 'text/plain; charset=utf-8' } })
	const body = llmsText(origin, CLI_BUILD, CLI_SHA256)
	return served(request, body, 'text/plain; charset=utf-8', `"${fnv1a(body)}"`)
}

/**
 * The paths that answer without a token, and the only ones: `servePublic` reads this table and nothing else. Nothing here reads the
 * Authorization header, a cookie or the environment, so the answer is the same for every caller and holds nothing about any account.
 */
const PUBLIC: Readonly<Record<string, (request: Request) => Response>> = {
	'/wa.mjs': (request) => served(request, CLI_SOURCE, 'text/javascript; charset=utf-8', `"${CLI_BUILD}"`, { 'Content-Disposition': 'attachment; filename="wa.mjs"' }),
	'/llms.txt': llms,
	'/llm.txt': llms, // the owner wrote this spelling
}

export const PUBLIC_PATHS: readonly string[] = Object.keys(PUBLIC)

/** The answer for a public path to GET or HEAD, or null for any other request. */
export function servePublic(request: Request, pathname: string): Response | null {
	if (request.method !== 'GET' && request.method !== 'HEAD') return null
	return Object.hasOwn(PUBLIC, pathname) ? PUBLIC[pathname]!(request) : null
}
