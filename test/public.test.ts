import { exports } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ROUTES } from '../src/api/routes'
import { CLI_BUILD, CLI_SHA256, CLI_SOURCE } from '../src/gen/cli-bundle'
import { llmsText } from '../src/llms'
import { PUBLIC_PATHS } from '../src/public'
import { UI_ROUTES } from '../src/ui/handler'
import spec from '../cli/spec.json'
import { AGENT_TEST_TOKEN, asAgent, captureLogs, SPLIT_ENV, withEnv } from './helpers'
import { ui } from './ui-helpers'

const call = (path: string, { host = 'wa.example.test', scheme = 'https', method = 'GET', headers = {} }: { host?: string; scheme?: string; method?: string; headers?: Record<string, string> } = {}) =>
	exports.default.fetch(new Request(`${scheme}://${host}${path}`, { method, headers, redirect: 'manual', ...(method === 'POST' || method === 'PUT' ? { body: '' } : {}) }))

const CALLERS: Record<string, Record<string, string>> = {
	'no token': {},
	'the page password as a bearer': { Authorization: 'Bearer test-token' },
	'a wrong bearer': { Authorization: 'Bearer nope' },
	'the agent key': { Authorization: `Bearer ${AGENT_TEST_TOKEN}` },
	'a session cookie': { Cookie: 'wa_session=1.abcdef' },
}

const PUBLIC = ['/wa.mjs', '/llms.txt', '/llm.txt']

afterEach(() => vi.restoreAllMocks())

describe('GET /wa.mjs', () => {
	it('serves the bundle the build made, as a JavaScript download, tagged with its build id', async () => {
		const response = await call('/wa.mjs')
		expect(response.status).toBe(200)
		expect(await response.text()).toBe(CLI_SOURCE)
		expect(CLI_SOURCE.startsWith(`#!/usr/bin/env node\n// wa build ${CLI_BUILD}`)).toBe(true)
		expect(Object.fromEntries(response.headers)).toMatchObject({
			'content-type': 'text/javascript; charset=utf-8',
			'content-disposition': 'attachment; filename="wa.mjs"',
			etag: `"${CLI_BUILD}"`,
			'cache-control': 'public, no-cache',
			'x-content-type-options': 'nosniff',
		})
		expect(response.headers.get('set-cookie')).toBeNull()
	})

	it('answers a client that holds the current copy with 304 and no body, however it spells the tag', async () => {
		for (const header of [`"${CLI_BUILD}"`, `W/"${CLI_BUILD}"`, `"other", "${CLI_BUILD}"`]) {
			const response = await call('/wa.mjs', { headers: { 'If-None-Match': header } })
			expect([response.status, await response.text(), response.headers.get('etag')]).toEqual([304, '', `"${CLI_BUILD}"`])
		}
		expect((await call('/wa.mjs', { headers: { 'If-None-Match': '"stale"' } })).status).toBe(200)
	})

	it('answers HEAD with the headers and no body, and any other method with the API refusal', async () => {
		const head = await call('/wa.mjs', { method: 'HEAD' })
		expect([head.status, await head.text(), head.headers.get('etag')]).toEqual([200, '', `"${CLI_BUILD}"`])
		for (const method of ['POST', 'PUT', 'DELETE']) expect((await call('/wa.mjs', { method })).status).toBe(401)
	})
})

describe('GET /llms.txt and /llm.txt', () => {
	it('serve one document, as text, with a tag that follows its body', async () => {
		const [a, b] = await Promise.all([call('/llms.txt'), call('/llm.txt')])
		expect(a.status).toBe(200)
		expect(await a.text()).toBe(await b.text())
		expect(a.headers.get('content-type')).toBe('text/plain; charset=utf-8')
		expect(a.headers.get('set-cookie')).toBeNull()
		const etag = a.headers.get('etag')!
		expect((await call('/llms.txt', { headers: { 'If-None-Match': etag } })).status).toBe(304)
		expect((await call('/llms.txt', { host: 'other.example.test' })).headers.get('etag')).not.toBe(etag)
	})

	it('builds every link from the origin of the request, whatever the host', async () => {
		for (const host of ['wa.example.test', 'my-worker.someone.workers.dev', 'wa.custom.example:8443']) {
			const text = await (await call('/llms.txt', { host })).text()
			const urls = [...text.matchAll(/https?:\/\/[^\s)`'"]+/g)].map((match) => new URL(match[0]).host)
			expect(urls.length).toBeGreaterThan(5)
			expect(new Set(urls)).toEqual(new Set([host]))
			expect(text).toContain(`curl -fsSL https://${host}/wa.mjs -o wa.mjs`)
			expect(text).toContain(`https://${host}/v1/accounts/default/mcp`)
			expect(text).toContain(`https://${host}/ui`)
		}
	})

	it('refuses a host a shell would read as more than a name, with one fixed answer that holds no byte of it', async () => {
		const hostile = ['wa.example.test$(id)', 'a;b.test', 'a&b.test', 'a`id`.test', 'a"b.test', 'a{b,c}.test', 'a*.test', "a'b.test", 'a(b).test', 'a!b.test', 'a=b.test', '[2001:db8::1]', 'a..b.test']
		const answers = new Set<string>()
		for (const host of hostile) {
			for (const path of ['/llms.txt', '/llm.txt']) {
				const request = { url: `https://${host}${path}`, method: 'GET', headers: new Headers() } as unknown as Request<unknown, IncomingRequestCfProperties> // workerd's Request refuses such a URL; WHATWG's URL, which the gateway reads it with, keeps it
				expect(new URL(request.url).hostname).toBe(host)
				const response = await (await import('../src/gateway')).default.fetch(request, SPLIT_ENV)
				const text = await response.text()
				expect([response.status, response.headers.get('content-type')], host).toEqual([400, 'text/plain; charset=utf-8'])
				expect(text).not.toMatch(/[$;&`"{}*'()!=]|example|2001|\.\./)
				expect(JSON.stringify([...response.headers])).not.toContain(host)
				answers.add(`${text}${JSON.stringify([...response.headers])}`)
			}
		}
		expect(answers.size).toBe(1)
	})

	it('writes https links for a plain-http request to any host but this machine, which keeps http', async () => {
		const plain = await (await call('/llms.txt', { scheme: 'http' })).text()
		expect(plain).toContain('curl -fsSL https://wa.example.test/wa.mjs -o wa.mjs')
		expect(plain).not.toContain('http://')
		for (const host of ['localhost:8788', '127.0.0.1:8788', '[::1]:8788']) {
			expect(await (await call('/llms.txt', { scheme: 'http', host })).text()).toContain(`login --url http://${host} `)
		}
		expect(await (await call('/llms.txt', { host: 'xn--caf-dma.test' })).text()).toContain('https://xn--caf-dma.test/wa.mjs')
	})

	it('gives the sha256 of the file /wa.mjs serves, and the command that checks a download against it', async () => {
		const served = await (await call('/wa.mjs')).arrayBuffer()
		const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', served))].map((byte) => byte.toString(16).padStart(2, '0')).join('')
		expect(CLI_SHA256).toBe(digest)
		expect(await (await call('/llms.txt')).text()).toContain(`echo "${digest}  wa.mjs" | shasum -a 256 -c\n`)
	})

	it('says what AGENTS.md "Auth" says an owner and an agent must do around the key', () => {
		const text = llmsText('https://x.test', CLI_BUILD, CLI_SHA256)
		for (const [what, pattern] of [
			['the agent asks before it skips, and an owner who used the installer gives it the one key file, used in place and never deleted', /Ask the owner whether they installed with `pnpm run setup`\. If they did, the key is already set: skip the rest of this step\. The owner gives you the one file `\.install\/agent-token` from their checkout, which holds only the key, or its content through your host's secret setting \(the last point of this step\)\. Use that file's full path in place of `~\/wa-agent-token` in the `login` line below, and never delete or move it\./],
			['the secrets file is the owner\'s and never read', /Read nothing else in `\.install\/`: `\.install\/secrets\.env` is the owner's and holds `API_TOKEN`\./],
			['only a key file the owner made by hand is deleted', /Once it succeeds, delete `~\/wa-agent-token` if the owner made it by hand as in step 2 \(`rm ~\/wa-agent-token`\)\. Never delete `\.install\/agent-token`\./],
			['a refused secret put stops the walk', /refused because the latest version is not deployed, stop and tell the owner/],
			['never deploy the latest version first, never versions secret put, and why', /Never take wrangler's offer to deploy the latest version first, and never use `wrangler versions secret put`: both start from the newest uploaded version/],
			['API_TOKEN stops working as a key', /setting `AGENT_TOKEN` does, and `API_TOKEN` no longer works as an API key, so any client that uses it .* must switch to the new key/],
			['the pages sign in with Cloudflare or the page password', /sign in \(with Cloudflare if they turned it on, else the page password, at first the secret `API_TOKEN`\)/],
			['MCP takes the key wa uses, a generated one included', /`Authorization: Bearer <your key>`, the key `wa` uses\./],
			['login reads a key file and deletes nothing, so a key file used in its place survives', /^node wa\.mjs login --url https:\/\/x\.test --token-file ~\/wa-agent-token$/m],
			['a sandboxed agent gets the key from its host, never the chat', /through your host's own secret or environment setting, as `WA_TOKEN`, with `WA_URL` set to `https:\/\/x\.test`\. Never ask for it in the conversation\. If your host has no such setting, tell the owner and stop\./],
		] as const) expect(text, what).toMatch(pattern)
		expect(text).not.toContain('&& rm')
	})

	it('has the shape of the llms.txt convention: a title, a summary quote, sections', () => {
		const lines = llmsText('https://x.test', CLI_BUILD, CLI_SHA256).split('\n')
		expect(lines[0]).toMatch(/^# \S/)
		expect(lines[2]).toMatch(/^> \S/)
		expect(lines.filter((line) => line.startsWith('## ')).length).toBeGreaterThanOrEqual(5)
		expect(lines.filter((line) => line.startsWith('# ')).length).toBe(1)
	})

	it('lists every subcommand the spec has, in order, and quotes the spec\'s own instructions', () => {
		const text = llmsText('https://x.test', CLI_BUILD, CLI_SHA256)
		const listed = [...text.matchAll(/^- `wa ([a-z ]+)`/gm)].map((match) => match[1]!)
		expect(listed.slice(0, spec.commands.length)).toEqual(spec.commands.map((command) => command.name))
		expect(listed.slice(spec.commands.length)).toEqual(['login'])
		expect(text).toContain(spec.instructions)
	})

	it('holds no secret, nothing about this deployment, and stays short enough to read in one go', () => {
		const text = llmsText('https://wacli-claudeflare.abcdefghijklmnop.workers.dev', CLI_BUILD, CLI_SHA256) // the origin repeats, so measure a real-length one
		for (const secret of ['test-token', AGENT_TEST_TOKEN]) expect(text).not.toContain(secret)
		expect(text).not.toMatch(/Bearer [A-Za-z0-9]{20,}/)
		expect(text).not.toMatch(/\b\d{7,}\b/)
		expect(Buffer.byteLength(text)).toBeLessThan(10_000)
	})
})

describe('the public paths answer the same to every caller and every deployment setting', () => {
	it.each(PUBLIC)('%s', async (path) => {
		const reference = await call(path)
		const wanted = [reference.status, await reference.text(), reference.headers.get('etag'), reference.headers.get('content-type')]
		for (const headers of Object.values(CALLERS)) {
			const response = await call(path, { headers })
			expect([response.status, await response.text(), response.headers.get('etag'), response.headers.get('content-type')]).toEqual(wanted)
		}
		for (const env of [SPLIT_ENV, withEnv({ SERVICE_MODE: 'read-send' }), withEnv({ AGENT_TOKEN: 'x' })]) {
			const response = await (await import('../src/gateway')).default.fetch(new Request(`https://wa.example.test${path}`), env)
			expect([response.status, await response.text()]).toEqual([wanted[0], wanted[1]])
		}
	})

	it('write no log line: Cloudflare already logs the request', async () => {
		const lines = captureLogs()
		for (const path of PUBLIC) for (const headers of Object.values(CALLERS)) await call(path, { headers })
		expect(lines).toEqual([])
	})
})

const GUESSES = [
	'/', '/wa', '/wa.js', '/cli', '/cli/wa.mjs', '/llms-full.txt', '/robots.txt', '/favicon.ico', '/sitemap.xml', '/.well-known/mcp.json', '/.well-known/ai-plugin.json', '/openapi.json',
	'/health', '/status', '/version', '/v1', '/v1/', '/v1/version', '/v1/accounts', '/v1/accounts/', '/v1/accounts/default', '/internal', '/internal/handshake', '/mcp', '/ui/', '/ui/x', '/download/wa.mjs',
]
const concrete = (path: string) => path.replace(/:[a-z]+/g, 'x')
const CANDIDATES = [
	...GUESSES,
	...PUBLIC,
	...ROUTES.map((row) => `/v1/accounts/default${concrete(row.path)}`),
	'/v1/accounts/default/mcp',
	'/v1/accounts/default/auth/start',
	...UI_ROUTES.map((row) => concrete(row.pattern.source.replace(/^\^|\$$/g, '').replace(/\\\//g, '/').replace(/\(\[\^\/\]\+\)/g, 'default'))),
]

describe('what answers without a token', () => {
	it('is exactly this list: a path that joins it must be added here on purpose', async () => {
		const open: string[] = []
		for (const path of new Set(CANDIDATES)) {
			for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH']) {
				const response = await call(path, { method })
				if (path.startsWith('/ui')) continue // the pages are checked below
				if (response.status !== 401) open.push(`${method} ${path} ${response.status}`)
			}
		}
		expect(open.sort()).toEqual([
			'GET /llm.txt 200',
			'GET /llms.txt 200',
			'GET /wa.mjs 200',
			'GET / 302',
			'HEAD /llm.txt 200',
			'HEAD /llms.txt 200',
			'HEAD /wa.mjs 200',
			'HEAD / 302',
		].sort())
	}, 90_000) // hundreds of requests: it passed 30 s once on a loaded machine

	it('is, for the pages, the routes marked public, which hold nothing of an account', async () => {
		const publicRoutes = UI_ROUTES.filter((row) => row.access === 'public').map((row) => `${row.method} ${row.pattern.source}`)
		expect(publicRoutes.sort()).toEqual(['GET ^\\/ui$', 'GET ^\\/ui$', 'POST ^\\/ui\\/login$', 'POST ^\\/ui\\/logout-session$'].sort())
		for (const row of UI_ROUTES.filter((each) => each.access === 'session')) {
			const path = concrete(row.pattern.source.replace(/^\^|\$$/g, '').replace(/\\\//g, '/').replace(/\(\[\^\/\]\+\)/g, 'default'))
			const response = await call(path, { method: row.method })
			expect(response.status, `${row.method} ${path}`).not.toBe(200)
		}
	})
})

describe('what the pages answer without a token when Cloudflare Access is on', () => {
	const ACCESS = withEnv({ ACCESS_TEAM_DOMAIN: 'public-check', ACCESS_AUD: 'f'.repeat(64) })

	it('is a 403 for every route that is not the password\'s, and a 404 for the password\'s own: nothing opens, and no form is served', async () => {
		for (const row of UI_ROUTES) {
			const path = concrete(row.pattern.source.replace(/^\^|\$$/g, '').replace(/\\\//g, '/').replace(/\(\[\^\/\]\+\)/g, 'default'))
			const served = UI_ROUTES.some((other) => other.method === row.method && other.pattern.test(path) && other.only !== 'password') // a path the password's rows alone answer is 404 here
			for (const credentials of [{}, { cookie: 'wacli_session=1.abc' }]) {
				const response = await ui(path, { method: row.method, form: row.method === 'POST' ? { token: 'test-token' } : undefined, ...credentials }, ACCESS)
				expect([row.method, path, response.status]).toEqual([row.method, path, served ? 403 : 404])
				expect(await response.text()).not.toContain('type="password"')
			}
		}
	})
})

describe('the build id on authenticated answers', () => {
	it('is on an answer after the bearer check, a refusal of the router included, and never before it', async () => {
		expect((await asAgent('/v1/accounts/default/chats')).headers.get('Wa-Cli-Build')).toBe(CLI_BUILD)
		expect((await asAgent('/v1/accounts/default/nowhere')).headers.get('Wa-Cli-Build')).toBe(CLI_BUILD)
		expect((await call('/v1/accounts/default/chats')).headers.get('Wa-Cli-Build')).toBeNull()
		expect((await call('/v1/accounts/default/chats', { headers: { Authorization: 'Bearer nope' } })).headers.get('Wa-Cli-Build')).toBeNull()
	})
})

const GATEWAY = import.meta.glob<string>('../src/gateway.ts', { eager: true, query: '?raw', import: 'default' })['../src/gateway.ts']!
const returnsIn = (from: string, to: string) => {
	const start = GATEWAY.indexOf(from)
	const end = GATEWAY.indexOf(to, start)
	expect([start, end].every((index) => index >= 0), `${from} ... ${to}`).toBe(true)
	return GATEWAY.slice(start, end).split('\n').filter((line) => /\breturn\b/.test(line)).map((line) => line.trim().replace(/\s*\/\/ .*$/, ''))
}

describe('what can answer before the bearer check, by construction', () => {
	it('is, in servePublic, one table whose paths are the ones probed above', () => {
		expect([...PUBLIC_PATHS].sort()).toEqual([...PUBLIC].sort())
	})

	it('is, in the gateway, these branches and no other: a new one must be added here, and to the probe, on purpose', () => {
		expect(returnsIn('async fetch(', 'return await serveApi(')).toEqual([
			"if (pathname === '/ui' || pathname.startsWith('/ui/')) return handleUi(request, env)",
			'if (published) return published',
			"if (pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) return new Response(null, { status: 302, headers: { Location: '/ui' } })",
		])
		expect(returnsIn('async function serveApi(', 'const caller = await bearerCaller(')).toEqual([
			"if (!api) return errorResponse('internal', 'server misconfigured')",
			"if (!(await holdsASecret(env, bearer))) return errorResponse('unauthorized', UNAUTHORIZED)",
			"return Response.json({ name: 'wacli-claudeflare', baileys: BAILEYS_VERSION, mode, unrecognizedMode: unrecognized, auth: describeSetting(auth), pages: describeSetting(readPages(env)) })",
			"if (!(await tokenMatches(bearer, api))) return errorResponse('unauthorized', UNAUTHORIZED)",
			'return Response.json(result, { status: result.ok && result.pairingKey.ok ? 200 : 502 })',
			"if (!(await holdsASecret(env, bearer))) return unauthorized(pathname)",
			"return errorResponse('internal', 'server misconfigured: the agent token is not usable, so no bearer token is accepted; GET /v1/version says why')",
		])
	})

	it('answers 401 for a path no one listed, under every prefix, by every method', async () => {
		const prefixes = ['/', '/v1/', '/v1/accounts/', '/v1/accounts/default/', '/v1/accounts/default/chats/', '/internal/', '/.well-known/', '/wa.mjs/', '/llms.txt/', '/static/', '/assets/']
		for (const prefix of prefixes) {
			for (const leaf of [crypto.randomUUID(), 'index.html', 'wa.mjs', 'llms.txt', 'x.txt']) {
				for (const method of ['GET', 'HEAD', 'POST', 'OPTIONS']) {
					const path = `${prefix}${leaf}`
					if (PUBLIC.includes(path)) continue
					expect((await call(path, { method })).status, `${method} ${path}`).toBe(401)
				}
			}
		}
	}, 120_000) // 220 requests through the gateway: it took more than the project's 30 s once in three clean-clone runs under load
})
