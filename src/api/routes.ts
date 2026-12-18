import * as v from 'valibot'
import { ISO_TIME } from '../read/time'
import type { CommandName, CommandParamKey } from '../commands/registry'

export const QUERY = {
	cursor: v.string(),
	limit: v.pipe(v.string(), v.regex(/^[0-9]{1,6}$/, 'limit must be a whole number'), v.transform(Number)),
	kind: v.string(),
	force: v.pipe(v.picklist(['true', 'false'], 'force must be true or false'), v.transform((text) => text === 'true')),
	unread: v.pipe(v.picklist(['true', 'false'], 'unread must be true or false'), v.transform((text) => text === 'true')),
	members: v.pipe(v.picklist(['true', 'false'], 'members must be true or false'), v.transform((text) => text === 'true')),
	incoming: v.pipe(v.picklist(['true', 'false'], 'incoming must be true or false'), v.transform((text) => text === 'true')),
	since: v.pipe(v.string(), v.regex(ISO_TIME, 'since must be an ISO 8601 time in UTC ending in Z')), // a time, whose digit runs are at most 4 long: not private, and no run of 7 digits for a log to hold
	after: v.string(), // a message id, letters only
} satisfies Record<string, v.GenericSchema<string, unknown>>

export type QueryName = keyof typeof QUERY

/** Cloudflare logs the path and the query, so a JID, a phone number or message text never becomes one of these. */
export type UrlName = QueryName | 'chat' | 'message'

type Method = 'GET' | 'POST' | 'DELETE'
export type Source = 'query' | 'body'

/** `PathKeys<'/chats/:chat/messages'>` is `'chat'`. */
export type PathKeys<Path extends string> = Path extends `${string}:${infer Key}/${infer Rest}` ? Key | PathKeys<`/${Rest}`> : Path extends `${string}:${infer Key}` ? Key : never

type BadPathKey<Path extends string, N extends CommandName> = Exclude<PathKeys<Path>, UrlName & CommandParamKey<N>>

type SourceOf<Key, M extends Method> = Key extends QueryName
	? M extends 'POST' ? Source : 'query'
	: M extends 'POST' ? 'body' : `${Key & string} is not a UrlName and a ${M} has no body, so leave it out`

type Declared<Key extends string, M extends Method> = [Key] extends [never] ? { readonly [name: string]: never } : { readonly [K in Key]?: SourceOf<K, M> } // `{}` as a target would accept any key

interface Row<M extends Method, Path extends string, N extends CommandName> {
	readonly method: M
	readonly path: [BadPathKey<Path, N>] extends [never] ? Path : `:${BadPathKey<Path, N>} must be a parameter of ${N} and one of UrlName`
	readonly command: N
	readonly params: Declared<Exclude<CommandParamKey<N>, PathKeys<Path>>, M> // a parameter the route leaves out is never supplied by a caller
}

declare const checked: unique symbol

export interface Route {
	readonly method: Method
	readonly path: string // under /v1/accounts/:account
	readonly command: CommandName
	readonly params: Readonly<Record<string, Source | undefined>>
	readonly [checked]: true // only route() makes one, so no row skips its compile-time checks
}

export function route<M extends Method, Path extends `/${string}`, N extends CommandName>(row: Row<M, Path, N>): Route
export function route(row: Omit<Route, typeof checked>): Route {
	return row as Route
}

export const ROUTES: readonly Route[] = [
	route({ method: 'GET', path: '/status', command: 'account.status', params: {} }),
	route({ method: 'POST', path: '/sync', command: 'sync', params: {} }),
	route({ method: 'GET', path: '/chats', command: 'chats.list', params: { kind: 'query', unread: 'query', cursor: 'query', limit: 'query' } }),
	route({ method: 'POST', path: '/chats/lookup', command: 'chats.lookup', params: { phone: 'body' } }),
	route({ method: 'POST', path: '/chats/find', command: 'chats.find', params: { name: 'body', limit: 'body' } }),
	route({ method: 'GET', path: '/chats/:chat', command: 'chats.get', params: { members: 'query' } }),
	route({ method: 'GET', path: '/chats/:chat/messages', command: 'messages.list', params: { since: 'query', cursor: 'query', limit: 'query' } }),
	route({ method: 'POST', path: '/messages/search', command: 'messages.search', params: { query: 'body', chat: 'body', cursor: 'body', limit: 'body' } }),
	route({ method: 'GET', path: '/messages', command: 'messages.since', params: { since: 'query', after: 'query', incoming: 'query', cursor: 'query', limit: 'query' } }),
	route({ method: 'POST', path: '/messages', command: 'messages.send', params: { chat: 'body', jid: 'body', text: 'body' } }), // the text and the JID are in the body, never in the URL
	route({ method: 'GET', path: '/messages/:message', command: 'messages.get', params: {} }),
	route({ method: 'GET', path: '/messages/:message/media', command: 'media.get', params: {} }),
	route({ method: 'GET', path: '/contacts', command: 'contacts.list', params: { cursor: 'query', limit: 'query' } }),
]
