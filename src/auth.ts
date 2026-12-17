import { tokenMatches } from './http'
import { AGENT_SCOPES } from './scopes'
import type { Scope } from './scopes'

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

/** The scopes a bearer carries on an account route; none means it is not a credential for one. */
export async function bearerScopes(env: Env, presented: string): Promise<readonly Scope[]> {
	const { api, agent } = secretsOf(env)
	switch (readAuth(env).mode) {
		case 'shared':
			return (await tokenMatches(presented, api)) ? AGENT_SCOPES : []
		case 'split':
			return (await tokenMatches(presented, agent)) ? AGENT_SCOPES : []
		case 'misconfigured':
			return []
	}
}

/** Whether the bearer is either configured secret, which is all `GET /v1/version` asks. */
export async function holdsASecret(env: Env, presented: string): Promise<boolean> {
	const { api, agent } = secretsOf(env)
	const [apiMatch, agentMatch] = await Promise.all([tokenMatches(presented, api), agent === '' ? false : tokenMatches(presented, agent)])
	return apiMatch || agentMatch
}

/** What `GET /v1/version` says about the setting: the mode and, when it is unusable, why. Nothing about either token. */
export const describeAuth = (setting: AuthSetting): { mode: AuthSetting['mode']; problem?: AuthProblem } =>
	setting.mode === 'misconfigured' ? { mode: setting.mode, problem: setting.problem } : { mode: setting.mode }

export const MISCONFIGURED_TEXT: Record<AuthProblem, string> = {
	'too-short': `AGENT_TOKEN is shorter than ${MIN_AGENT_TOKEN_LENGTH} characters`,
	'same-as-api-token': 'AGENT_TOKEN is the same value as API_TOKEN',
}

export type PagesProblem = 'half-set' | 'bad-team-domain' | 'bad-audience' | 'bad-emails' | 'emails-without-access'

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

/** The only reader of the Access settings. Neither is in the generated `Env`: they may be vars or secrets. */
export function readPages(env: Env): PagesSetting {
	const { ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: audience, ACCESS_EMAILS: emailList } = env as { ACCESS_TEAM_DOMAIN?: unknown; ACCESS_AUD?: unknown; ACCESS_EMAILS?: unknown }
	const [teamDomain, aud, listed] = [trimmed(team), trimmed(audience), trimmed(emailList)]
	if (teamDomain === '' && aud === '') return listed === '' ? { mode: 'password' } : { mode: 'misconfigured', problem: 'emails-without-access' }
	if (teamDomain === '' || aud === '') return { mode: 'misconfigured', problem: 'half-set' }
	const label = TEAM_DOMAIN.exec(teamDomain)?.[1]
	if (label === undefined) return { mode: 'misconfigured', problem: 'bad-team-domain' }
	if (!AUDIENCE.test(aud)) return { mode: 'misconfigured', problem: 'bad-audience' }
	const emails = listed.split(',').map((email) => email.trim().toLowerCase()).filter((email) => email !== '')
	if (listed !== '' && (emails.length === 0 || !emails.every((email) => email.includes('@')))) return { mode: 'misconfigured', problem: 'bad-emails' }
	return { mode: 'access', issuer: `https://${label.toLowerCase()}.cloudflareaccess.com`, audience: aud, emails }
}

/** What `GET /v1/version` says about the pages: the mode and, when unusable, why. Never the team domain or the AUD tag. */
export const describePages = (setting: PagesSetting): { mode: PagesSetting['mode']; problem?: PagesProblem } =>
	setting.mode === 'misconfigured' ? { mode: setting.mode, problem: setting.problem } : { mode: setting.mode }
