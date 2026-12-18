import { generatedKey } from './api-key'
import { tokenMatches } from './http'
import { AGENT_SCOPES } from './scopes'
import type { Caller } from './scopes'

export const MIN_AGENT_TOKEN_LENGTH = 32

export type AuthProblem = 'too-short' | 'same-as-api-token'

/**
 * `shared`: AGENT_TOKEN is not set, so API_TOKEN is still accepted as a bearer, with the agent's scopes. This is the state before the owner sets the secret.
 * `split`: AGENT_TOKEN is the bearer, and API_TOKEN is the pages' password only.
 * `misconfigured`: AGENT_TOKEN is set and unusable, so no bearer is accepted on an account route.
 */
export type AuthSetting = { readonly mode: 'shared' | 'split' } | { readonly mode: 'misconfigured'; readonly problem: AuthProblem }

const trimmed = (raw: unknown): string => (typeof raw === 'string' ? raw.trim() : '')

/**
 * The only reader of both secrets. Surrounding whitespace is never part of a token: a header value loses it, so a secret set with it could never match.
 * AGENT_TOKEN is optional, so it is not in the generated `Env`: `wrangler types` lists only what `secrets.required` names.
 */
export const secretsOf = (env: Env): { readonly api: string; readonly agent: string } => ({ api: trimmed(env.API_TOKEN), agent: trimmed((env as { AGENT_TOKEN?: unknown }).AGENT_TOKEN) })

/** An empty value is unset. */
export function readAuth(env: Env): AuthSetting {
	const { api, agent } = secretsOf(env)
	if (agent === '') return { mode: 'shared' }
	if (agent === api) return { mode: 'misconfigured', problem: 'same-as-api-token' } // the agent would hold the pages' password
	if (agent.length < MIN_AGENT_TOKEN_LENGTH) return { mode: 'misconfigured', problem: 'too-short' }
	return { mode: 'split' }
}

/** Who a bearer is on an account route: its scopes (none means it is not a credential for one) and, for a generated key, which key. */
export async function bearerCaller(env: Env, presented: string): Promise<Caller> {
	const { api, agent } = secretsOf(env)
	const { mode } = readAuth(env)
	if (mode === 'misconfigured') return { scopes: [], keyId: null }
	if (await tokenMatches(presented, mode === 'shared' ? api : agent)) return { scopes: AGENT_SCOPES, keyId: null }
	return generatedKey(env, presented)
}

/** Whether the bearer is either configured secret or the generated key, which is all `GET /v1/version` asks. */
export async function holdsASecret(env: Env, presented: string): Promise<boolean> {
	const { api, agent } = secretsOf(env)
	const [apiMatch, agentMatch] = await Promise.all([tokenMatches(presented, api), agent === '' ? false : tokenMatches(presented, agent)])
	return apiMatch || agentMatch || (await generatedKey(env, presented)).scopes.length > 0
}

/** What `GET /v1/version` says about a setting: the mode and, when it is unusable, why. Nothing about a token, a team or an audience. */
export const describeSetting = <S extends AuthSetting | PagesSetting>(setting: S): { mode: S['mode']; problem?: Extract<S, { mode: 'misconfigured' }>['problem'] } =>
	setting.mode === 'misconfigured' ? { mode: setting.mode, problem: setting.problem } : { mode: setting.mode }

export const MISCONFIGURED_TEXT: Record<AuthProblem, string> = {
	'too-short': `AGENT_TOKEN is shorter than ${MIN_AGENT_TOKEN_LENGTH} characters`,
	'same-as-api-token': 'AGENT_TOKEN is the same value as API_TOKEN',
}

export type PagesProblem = 'half-set' | 'bad-team-domain' | 'bad-audience' | 'bad-emails' | 'emails-without-access'

/** What the account page and the command say about a refused Access setting. They name the field, never its value. */
export const PAGES_PROBLEM_TEXT: Record<PagesProblem, string> = {
	'half-set': 'Give both the team domain and the application audience tag.',
	'bad-team-domain': 'The team domain must look like your-team or your-team.cloudflareaccess.com.',
	'bad-audience': 'The application audience tag must be 16 to 128 letters, digits, hyphens or underscores.',
	'bad-emails': 'List emails separated by commas, each with an @, or leave the field empty.',
	'emails-without-access': 'Give the team domain and the application audience tag before listing emails.',
}

/**
 * How the pages sign the owner in.
 * `password`: the shared page password (API_TOKEN) and its cookie. This is every deploy that sets neither Access setting.
 * `access`: a request is signed in when it carries a valid Cloudflare Access application token (and, when `emails` is not empty, the token's email is listed); the password sign-in is closed.
 * `misconfigured`: exactly one Access setting is set, ACCESS_EMAILS is set without them, or a setting is malformed. The pages are closed, and never fall back to the password.
 */
export type PagesSetting =
	| { readonly mode: 'password' }
	| { readonly mode: 'access'; readonly issuer: string; readonly audience: string; readonly emails: readonly string[] } // `emails` is lowercase; empty means every email the Access policy lets through
	| { readonly mode: 'misconfigured'; readonly problem: PagesProblem }

const TEAM_DOMAIN = /^(?:https:\/\/)?([a-z0-9-]+)(?:\.cloudflareaccess\.com)?\/?$/i
const AUDIENCE = /^[A-Za-z0-9_-]{16,128}$/ // Cloudflare's AUD tag is a long hex string; its exact length was not confirmed, so the shape is loose

/** What the Access settings are made of, as typed or stored: the one input of the rules below, from the Worker's settings or from the pages' form. */
export interface AccessInput {
	readonly team: unknown
	readonly audience: unknown
	readonly emails: unknown
}

/** The rules for an Access setting, shared by the Worker settings and the form on the account page. */
export function parsePages(input: AccessInput): PagesSetting {
	const [teamDomain, aud, listed] = [trimmed(input.team), trimmed(input.audience), trimmed(input.emails)]
	if (teamDomain === '' && aud === '') return listed === '' ? { mode: 'password' } : { mode: 'misconfigured', problem: 'emails-without-access' }
	if (teamDomain === '' || aud === '') return { mode: 'misconfigured', problem: 'half-set' }
	const label = TEAM_DOMAIN.exec(teamDomain)?.[1]
	if (label === undefined) return { mode: 'misconfigured', problem: 'bad-team-domain' }
	if (!AUDIENCE.test(aud)) return { mode: 'misconfigured', problem: 'bad-audience' }
	const emails = listed.split(',').map((email) => email.trim().toLowerCase()).filter((email) => email !== '')
	if (listed !== '' && (emails.length === 0 || !emails.every((email) => email.includes('@')))) return { mode: 'misconfigured', problem: 'bad-emails' }
	return { mode: 'access', issuer: `https://${label.toLowerCase()}.cloudflareaccess.com`, audience: aud, emails }
}

/** The only reader of the Worker's Access settings. Neither is in the generated `Env`: they may be vars or secrets. */
export function readPages(env: Env): PagesSetting {
	const { ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: audience, ACCESS_EMAILS: emails } = env as { ACCESS_TEAM_DOMAIN?: unknown; ACCESS_AUD?: unknown; ACCESS_EMAILS?: unknown }
	return parsePages({ team, audience, emails })
}

/** Who set the Access sign-in: the deploy (its settings win, whatever they say), the owner on the pages, or no one. */
export type UsablePages = Exclude<PagesSetting, { readonly mode: 'misconfigured' }>

export interface PagesChoice {
	readonly setting: UsablePages
	readonly setBy: 'deploy' | 'owner' | null
}

/** `deploy` is what the Worker's settings say, already known to be usable. A stored setting is validated when it is saved, and one that no longer parses as Access is ignored. */
export function choosePages(deploy: UsablePages, stored: AccessInput | null): PagesChoice {
	if (deploy.mode !== 'password') return { setting: deploy, setBy: 'deploy' }
	const owner = stored === null ? deploy : parsePages(stored)
	return owner.mode === 'access' ? { setting: owner, setBy: 'owner' } : { setting: deploy, setBy: null }
}
