import type { MediaType } from './part'

interface Described {
	kind: MediaType
	mime: string // a plain `type/subtype` the service accepted, else `application/octet-stream`
	name: string // safe to put in a header and on a disk; the sender's file name, cleaned, or a made-up one
	sha256: string | null // the file's SHA-256 as the sender stated it, base64: what a client checks a saved file against
}

/** What `media.get` answers a REST or CLI caller: the file, whole when it was checked before it went out (a `Uint8Array`) and as a stream when it was not. */
export interface MediaAnswer extends Described {
	body: ReadableStream<Uint8Array> | Uint8Array
}

/** What it answers an MCP caller, for an image small enough to show a model: the object has decrypted it and written it as base64, so the gateway only places the string in the result. */
export interface MediaInline extends Described {
	size: number
	data: string
}

const MIME = /^[a-z0-9][a-z0-9._+-]{0,60}\/[a-z0-9][a-z0-9._+-]{0,60}$/

/** The sender's mime type is theirs to write: only a bare `type/subtype` is passed on, its parameters (`; codecs=opus`) dropped. */
export const mimeOf = (given: string | null): string => {
	const bare = given?.split(';')[0]?.trim().toLowerCase() ?? ''
	return MIME.test(bare) ? bare : 'application/octet-stream'
}

const SUFFIX = /^[a-z0-9]{1,8}$/

const DEFAULT_NAME: Record<MediaType, string> = { image: 'image', video: 'video', audio: 'audio', document: 'document', sticker: 'sticker' }

/** `image/jpeg` is `jpg`; any other subtype that is plain letters and digits is its own extension. */
const extensionOf = (mime: string): string => {
	const subtype = mime.slice(mime.indexOf('/') + 1)
	return subtype === 'jpeg' ? 'jpg' : SUFFIX.test(subtype) ? subtype : 'bin'
}

const UNSAFE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}/\\:*?"<>|]+/gu // controls, bidirectional and zero-width characters, lone surrogates (which encodeURIComponent refuses), and what a path or a header cannot hold

/**
 * A file name for a download. The sender wrote it, so it is cleaned, not trusted: no path, no control or invisible character, no leading dot, at most
 * 100 characters (code points, so a character is never cut in two). With none left it is made from the kind and the mime type. It is never built from a chat, a JID or a number.
 */
export function nameOf(given: string | null, kind: MediaType, mime: string): string {
	const cut = (given ?? '').replace(UNSAFE, '_').replace(/^[. _]+/, '')
	const cleaned = Array.from(cut).slice(0, 100).join('').trim()
	return /[\p{L}\p{N}]/u.test(cleaned) ? cleaned : `${DEFAULT_NAME[kind]}.${extensionOf(mime)}`
}

const attrChar = (text: string): string => encodeURIComponent(text).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)

/** `attachment`, with an ASCII name for old clients and the whole name in RFC 5987's form. */
export const dispositionOf = (name: string): string => `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')}"; filename*=UTF-8''${attrChar(name)}`

/** The file as a REST response. Whatever the sender said it is, it is only ever downloaded: never rendered, never cached, never sniffed. */
export function bytesResponse({ body, mime, name, sha256 }: MediaAnswer): Response {
	return new Response(body, {
		headers: {
			'Content-Type': mime,
			'Content-Disposition': dispositionOf(name),
			'Cache-Control': 'private, no-store',
			'X-Content-Type-Options': 'nosniff',
			'Content-Security-Policy': "default-src 'none'; sandbox",
			...(body instanceof ReadableStream ? {} : { 'Content-Length': String(body.byteLength) }),
			...(sha256 === null ? {} : { 'Wa-Sha256': sha256 }), // the sender's word for what the bytes hash to; the CLI checks the file it saves against it
		},
	})
}
