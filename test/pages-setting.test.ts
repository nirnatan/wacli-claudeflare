import { describe, expect, it } from 'vitest'
import { describePages, readPages } from '../src/auth'
import { withEnv } from './helpers'

const AUD = 'a1b2c3d4'.repeat(8)
const read = (team: unknown, aud: unknown) => readPages(withEnv({ ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: aud }))
const ACCESS = { mode: 'access', issuer: 'https://team.cloudflareaccess.com', audience: AUD }

describe('readPages', () => {
	it('is the password for a deploy with neither setting, however it is empty', () => {
		expect(readPages(withEnv({}))).toEqual({ mode: 'password' })
		expect(read('', '')).toEqual({ mode: 'password' })
		expect(read('  \n', '\t')).toEqual({ mode: 'password' })
		expect(read(undefined, 7)).toEqual({ mode: 'password' }) // a value that is not text is unset
	})

	it.each([
		['a bare label', 'team'],
		['a host', 'team.cloudflareaccess.com'],
		['an origin', 'https://team.cloudflareaccess.com'],
		['an origin with a slash', 'https://team.cloudflareaccess.com/'],
		['capitals and spaces', '  Team.CloudflareAccess.com\n'],
	])('is access for %s, normalised to the origin', (_what, team) => {
		expect(read(team, AUD)).toEqual(ACCESS)
	})

	it('trims the audience', () => {
		expect(read('team', ` ${AUD}\n`)).toEqual(ACCESS)
	})

	it.each([
		['only the team domain', 'team', ''],
		['only the audience', '', AUD],
	])('is misconfigured when %s is set', (_what, team, aud) => {
		expect(read(team, aud)).toEqual({ mode: 'misconfigured', problem: 'half-set' })
	})

	it.each([
		['a plain-http origin', 'http://team.cloudflareaccess.com'],
		['another domain', 'team.example.com'],
		['a nested host', 'a.b.cloudflareaccess.com'],
		['a path', 'https://team.cloudflareaccess.com/x'],
		['a port', 'team.cloudflareaccess.com:8443'],
		['a host that only ends like it', 'team.cloudflareaccess.com.evil.test'],
		['a user in front', 'https://u@team.cloudflareaccess.com'],
		['spaces inside', 'my team'],
	])('is misconfigured for a team domain with %s', (_what, team) => {
		expect(read(team, AUD)).toEqual({ mode: 'misconfigured', problem: 'bad-team-domain' })
	})

	it.each([
		['too short', 'abc123'],
		['too long', 'a'.repeat(129)],
		['a character outside the tag alphabet', `${'a'.repeat(31)}!`],
		['spaces inside', `${'a'.repeat(20)} ${'a'.repeat(20)}`],
	])('is misconfigured for an audience that is %s', (_what, aud) => {
		expect(read('team', aud)).toEqual({ mode: 'misconfigured', problem: 'bad-audience' })
	})
})

describe('describePages', () => {
	it('says the mode, and for a misconfiguration why, and never the team or the audience', () => {
		expect(describePages(read('team', AUD))).toEqual({ mode: 'access' })
		expect(describePages(readPages(withEnv({})))).toEqual({ mode: 'password' })
		expect(describePages(read('team', ''))).toEqual({ mode: 'misconfigured', problem: 'half-set' })
	})
})
