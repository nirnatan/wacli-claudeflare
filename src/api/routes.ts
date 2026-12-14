import * as v from 'valibot'
import type { CommandName, CommandParamKey } from '../commands/registry'

/** Every query parameter there is, with the decoder that turns its text into the value a command sees. A name that is not here cannot appear in a URL, and the router refuses what does not decode. */
export const QUERY = {
	cursor: v.string(),
	limit: v.pipe(v.string(), v.regex(/^[0-9]{1,6}$/, 'limit must be a whole number'), v.transform(Number)),
	kind: v.string(),
	force: v.pipe(v.picklist(['true', 'false'], 'force must be true or false'), v.transform((text) => text === 'true')),
} satisfies Record<string, v.GenericSchema<string, unknown>>

export type QueryName = keyof typeof QUERY

/** Every name that may appear in a URL, whether as a query parameter or a `:name` path segment. Cloudflare logs the path and the query, so a JID, a phone number or message text never goes here: adding a name is a decision. */
export type UrlName = QueryName | 'chat' | 'message'

type Method = 'GET' | 'POST' | 'DELETE'
export type Source = 'query' | 'body'

/** The names of the `:name` segments of a path, so `PathKeys<'/chats/:chat/messages'>` is `'chat'`. */
export type PathKeys<Path extends string> = Path extends `${string}:${infer Key}/${infer Rest}` ? Key | PathKeys<`/${Rest}`> : Path extends `${string}:${infer Key}` ? Key : never

type BadPathKey<Path extends string, N extends CommandName> = Exclude<PathKeys<Path>, UrlName & CommandParamKey<N>>

/** What a route may declare for a parameter of the command: a query name can come from the query, anything else only from a body, and only a POST has one. A path parameter is never declared, the path says it. */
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

/** A route as the router reads it. `route` is the only way to make one, and it is where a wrong row fails to compile. */
export interface Route {
	readonly method: Method
	readonly path: string // under /v1/accounts/:account
	readonly command: CommandName
	readonly params: Readonly<Record<string, Source | undefined>>
}

/** Names a command and where each of its parameters comes from. A command or a parameter that does not exist, a body on a `GET` or `DELETE`, a name outside `UrlName` in the path or query, and a path segment the command has no parameter for do not compile. */
export function route<M extends Method, Path extends `/${string}`, N extends CommandName>(row: Row<M, Path, N>): Route
export function route(row: Route): Route {
	return row
}

export const ROUTES: readonly Route[] = [
	route({ method: 'GET', path: '/status', command: 'auth.status', params: {} }),
	route({ method: 'POST', path: '/pairing', command: 'auth.start', params: { method: 'body', phone: 'body' } }),
	route({ method: 'DELETE', path: '/pairing', command: 'auth.cancel', params: {} }),
	route({ method: 'DELETE', path: '/session', command: 'auth.logout', params: { force: 'query' } }),
]
