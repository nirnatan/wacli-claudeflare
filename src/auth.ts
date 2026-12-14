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

// The secret is optional, so it is not in the generated `Env`: wrangler types only lists what the config requires or .dev.vars holds.
const agentTokenOf = (env: Env): string => {
	const raw: unknown = (env as { AGENT_TOKEN?: unknown }).AGENT_TOKEN
	return typeof raw === 'string' ? raw : ''
}

/** The only reader of `env.AGENT_TOKEN`. An empty value is unset, as `.dev.vars.example` leaves it. */
export function readAuth(env: Env): AuthSetting {
	const agent = agentTokenOf(env)
	if (agent === '') return { mode: 'shared' }
	if (agent === env.API_TOKEN) return { mode: 'misconfigured', problem: 'same-as-api-token' } // the agent would hold the pages' password
	if (agent.length < MIN_AGENT_TOKEN_LENGTH) return { mode: 'misconfigured', problem: 'too-short' }
	return { mode: 'split' }
}

/** The scopes a bearer carries on an account route; none means it is not a credential for one. */
export async function bearerScopes(env: Env, presented: string): Promise<readonly Scope[]> {
	const setting = readAuth(env)
	switch (setting.mode) {
		case 'shared':
			return (await tokenMatches(presented, env.API_TOKEN)) ? AGENT_SCOPES : []
		case 'split':
			return (await tokenMatches(presented, agentTokenOf(env))) ? AGENT_SCOPES : []
		case 'misconfigured':
			return []
	}
}

/** Whether the bearer is either configured secret, which is all `GET /v1/version` asks. */
export async function holdsASecret(env: Env, presented: string): Promise<boolean> {
	const agent = agentTokenOf(env)
	const [api, agentMatch] = await Promise.all([tokenMatches(presented, env.API_TOKEN), agent === '' ? false : tokenMatches(presented, agent)])
	return api || agentMatch
}

/** What `GET /v1/version` says about the setting: the mode and, when it is unusable, why. Nothing about either token. */
export const describeAuth = (setting: AuthSetting): { mode: AuthSetting['mode']; problem?: AuthProblem } =>
	setting.mode === 'misconfigured' ? { mode: setting.mode, problem: setting.problem } : { mode: setting.mode }

export const MISCONFIGURED_TEXT: Record<AuthProblem, string> = {
	'too-short': `AGENT_TOKEN is shorter than ${MIN_AGENT_TOKEN_LENGTH} characters`,
	'same-as-api-token': 'AGENT_TOKEN is the same value as API_TOKEN',
}
