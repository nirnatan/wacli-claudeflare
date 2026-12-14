import type { CommandName, CommandParamKey } from '../commands/registry'

/** The only query parameter names there are. A phone number or a search word in a URL is logged by Cloudflare, so adding a name here is a decision. */
export type QueryName = 'cursor' | 'limit' | 'kind' | 'force'

export type ParamSource = 'path' | 'query' | 'body'
type SourceOf<Key> = Key extends QueryName ? ParamSource : Exclude<ParamSource, 'query'>

/** Names a command and where each of its parameters comes from. A command name or a parameter name that does not exist, and a query source for a name outside `QueryName`, do not compile. */
export type RouteFor<N extends CommandName> = {
	readonly method: 'GET' | 'POST' | 'DELETE'
	readonly path: `/${string}` // under /v1/accounts/:account; `:name` segments are path parameters
	readonly command: N
	readonly params: { readonly [Key in CommandParamKey<N>]?: SourceOf<Key> } // a parameter the route leaves out is never supplied by a caller
}

export type Route = { [N in CommandName]: RouteFor<N> }[CommandName]

export const ROUTES = [
	{ method: 'GET', path: '/status', command: 'auth.status', params: {} },
	{ method: 'POST', path: '/pairing', command: 'auth.start', params: { method: 'body', phone: 'body' } },
	{ method: 'DELETE', path: '/pairing', command: 'auth.cancel', params: {} },
	{ method: 'DELETE', path: '/session', command: 'auth.logout', params: { force: 'query' } },
] as const satisfies readonly Route[]
