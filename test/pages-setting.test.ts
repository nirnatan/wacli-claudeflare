import { describe, expect, it } from 'vitest'
import { describeSetting, readPages } from '../src/auth'
import { withEnv } from './helpers'

const AUD = 'a1b2c3d4'.repeat(8)
const read = (team: unknown, aud: unknown) => readPages(withEnv({ ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: aud }))
const ACCESS = { mode: 'access', issuer: 'https://team.cloudflareaccess.com', audience: AUD, emails: [] }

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

describe('ACCESS_EMAILS', () => {
	const withList = (list: unknown, team: unknown = 'team', aud: unknown = AUD) => readPages(withEnv({ ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: aud, ACCESS_EMAILS: list }))

	it('is every email the policy allows when unset, empty or blank', () => {
		for (const list of [undefined, '', ' \n', 7]) expect(withList(list)).toEqual(ACCESS)
	})

	it('is a trimmed, lowercase list, with empty entries dropped', () => {
		expect(withList(' Owner@Example.test, ,second@example.test,')).toEqual({ ...ACCESS, emails: ['owner@example.test', 'second@example.test'] })
	})

	it.each([
		['an entry with no @', 'owner@example.test, nobody'],
		['only commas', ' , ,'],
		['text with no address', 'nobody'],
	])('is misconfigured for %s', (_what, list) => {
		expect(withList(list)).toEqual({ mode: 'misconfigured', problem: 'bad-emails' })
	})

	it('is misconfigured when set without the two Access settings', () => {
		expect(readPages(withEnv({ ACCESS_EMAILS: 'owner@example.test' }))).toEqual({ mode: 'misconfigured', problem: 'emails-without-access' })
		expect(withList('nobody', '', '')).toEqual({ mode: 'misconfigured', problem: 'emails-without-access' })
	})

	it('leaves a half-set Access setting as half-set', () => {
		expect(withList('owner@example.test', 'team', '')).toEqual({ mode: 'misconfigured', problem: 'half-set' })
	})

	it('is not reported by describeSetting beyond the mode and the problem', () => {
		expect(describeSetting(withList('owner@example.test'))).toEqual({ mode: 'access' })
		expect(describeSetting(withList('nobody'))).toEqual({ mode: 'misconfigured', problem: 'bad-emails' })
	})
})

describe('describeSetting', () => {
	it('says the mode, and for a misconfiguration why, and never the team or the audience', () => {
		expect(describeSetting(read('team', AUD))).toEqual({ mode: 'access' })
		expect(describeSetting(readPages(withEnv({})))).toEqual({ mode: 'password' })
		expect(describeSetting(read('team', ''))).toEqual({ mode: 'misconfigured', problem: 'half-set' })
	})
})
