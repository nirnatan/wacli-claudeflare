import { createServer } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ROUTES } from '../../src/api/routes'
import { commandNamed } from '../../src/commands/registry'
import type { CommandName } from '../../src/commands/registry'
import { allTools } from '../../src/mcp/tools'

const MAIN = resolve(import.meta.dirname, '../../cli/main.mjs')
const TOKEN = 'route-test-token-0123456789abcdef0123456789'

interface Seen {
	method: string
	url: string
	authorization: string | undefined
	body: string
}

let seen: Seen[] = []
let server: ReturnType<typeof createServer>
let base = ''

const textOf = (req: IncomingMessage) => new Promise<string>((done) => { const chunks: Buffer[] = []; req.on('data', (chunk: Buffer) => chunks.push(chunk)); req.on('end', () => done(Buffer.concat(chunks).toString('utf8'))) })

beforeAll(async () => {
	server = createServer((req, res) => {
		void textOf(req).then((body) => {
			seen.push({ method: req.method ?? '', url: req.url ?? '', authorization: req.headers.authorization, body })
			const file = (req.url ?? '').endsWith('/media') // a route that answers bytes
			res.writeHead(200, { 'Content-Type': file ? 'application/octet-stream' : 'application/json' })
			res.end(file ? 'bytes' : '{"ok":true}')
		})
	})
	await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
	base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})

afterAll(() => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()) }))

interface Prop { type: string; enum?: string[] }

/** A value for each parameter, made from the tool's JSON Schema (never from the CLI's spec): what a caller could type, and what the route should carry. */
function sampleOf(name: string, prop: Prop): { flag: string[]; wire: string | number | boolean } {
	if (prop.type === 'integer') return { flag: [`--${name}`, '7'], wire: 7 }
	if (prop.type === 'boolean') return { flag: [`--${name}`], wire: true }
	const value = prop.enum?.[0] ?? `sample ${name}/&?`
	return { flag: [`--${name}`, value], wire: value }
}

const downloads = mkdtempSync(join(tmpdir(), 'wa-cli-routes-'))
let downloaded = 0
/** A route that answers a file needs `--out`, which the CLI keeps to itself; each call gets a file of its own. */
const outFor = (command: CommandName): string[] => (commandNamed(command).answer === 'bytes' ? ['--out', join(downloads, `file-${downloaded++}`)] : [])

const run = async (argv: string[], env: Record<string, string> = {}): Promise<number> => {
	const { run: main } = (await import(MAIN)) as { run: (argv: string[], ctx: unknown) => Promise<number> }
	const noStdin = { isTTY: false, async *[Symbol.asyncIterator]() {} }
	return main(argv, { env: { WA_URL: base, WA_TOKEN: TOKEN, XDG_CONFIG_HOME: '/nonexistent', ...env }, platform: process.platform, stdin: noStdin, stdout: { write: () => undefined }, stderr: { write: () => undefined }, fetch: globalThis.fetch })
}

describe('every command sends the request its route says', () => {
	for (const route of ROUTES) {
		const tool = allTools().find((candidate) => candidate.command === route.command)!
		const properties = (tool.definition.inputSchema.properties ?? {}) as unknown as Record<string, Prop>
		const required = new Set(tool.definition.inputSchema.required ?? [])
		const words = tool.definition.name.replace('_', ' ').split(' ')

		const expectation = (names: string[]) => {
			const samples = Object.fromEntries(names.map((name) => [name, sampleOf(name, properties[name]!)]))
			const pathKeys = [...route.path.matchAll(/:([a-z]+)/g)].map((match) => match[1]!)
			const path = pathKeys.reduce((text, key) => text.replace(`:${key}`, encodeURIComponent(String(samples[key]!.wire))), route.path)
			const query = new URLSearchParams(names.filter((name) => route.params[name] === 'query').map((name) => [name, String(samples[name]!.wire)]))
			const bodyNames = Object.keys(route.params).filter((name) => route.params[name] === 'body')
			const body = bodyNames.length === 0 ? '' : JSON.stringify(Object.fromEntries(names.filter((name) => route.params[name] === 'body').map((name) => [name, samples[name]!.wire])))
			return { samples, expected: { method: route.method, url: `/v1/accounts/default${path}${query.size > 0 ? `?${query.toString()}` : ''}`, authorization: `Bearer ${TOKEN}`, body } }
		}

		it(`${route.method} ${route.path} for ${words.join(' ')}, with every parameter and with only the required ones`, async () => {
			for (const names of [Object.keys(properties), Object.keys(properties).filter((name) => required.has(name))]) {
				seen = []
				const { samples, expected } = expectation(names)
				expect(await run([...words, ...names.flatMap((name) => samples[name]!.flag), ...outFor(route.command)])).toBe(0)
				expect(seen).toEqual([expected])
			}
		})
	}

	const HOSTILE = ['.', '..', '', '%2e', '%2e%2e', '.%2e', '%2E.', '../x', 'a/../b', '/', '?x=1', '#x', '\\', '\\..', ' ', '\t..', '..\n', '%', '%00', '。', '．．']

	it('never sends a path parameter or an account that leaves its route, whatever the value: refused before any request, or one segment of the route', async () => {
		for (const route of ROUTES) {
			const tool = allTools().find((candidate) => candidate.command === route.command)!
			const words = tool.definition.name.replace('_', ' ').split(' ')
			const segments = route.path.split('/').length + 3 // '', v1, accounts, the account
			const pathKeys = [...route.path.matchAll(/:([a-z]+)/g)].map((match) => match[1]!)
			const cases = [...pathKeys.flatMap((key) => HOSTILE.map((value) => ({ argv: [...words, `--${key}`, value, ...outFor(route.command)], account: 'default' }))), ...HOSTILE.map((account) => ({ argv: [...words, ...pathKeys.flatMap((key) => [`--${key}`, 'chat_1']), ...outFor(route.command)], account }))]
			for (const { argv, account } of cases) {
				seen = []
				const exit = await run(argv, { WA_ACCOUNT: account })
				const pathname = seen[0] === undefined ? null : new URL(seen[0].url, base).pathname
				const verdict = pathname === null ? `refused, exit ${exit}` : pathname.startsWith('/v1/accounts/default/') && pathname.split('/').length === segments ? 'one segment of its route' : `left its route: ${pathname}`
				expect(['refused, exit 2', 'one segment of its route'], JSON.stringify({ argv, account })).toContain(verdict)
			}
		}
	})

	it('covers every route and every tool', () => {
		expect(ROUTES.map((route) => route.command).sort()).toEqual(allTools().map((tool) => tool.command).sort())
	})
})
