import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig, type Plugin } from 'vitest/config'

const path = (relative: string) => resolve(import.meta.dirname, relative)

process.env.API_TOKEN ??= 'test-token' // wrangler looks for a required secret in the environment, not in the bindings below, and warns once per test file without it

// Baileys and the MCP SDK ship maps to sources npm leaves out, and Vite warns once per file it loads.
const dropDependencySourcemaps: Plugin = {
	name: 'drop-dependency-sourcemaps',
	enforce: 'pre',
	load(id) {
		if (!id.includes('/node_modules/') || !/\.[cm]?js$/.test(id)) return null
		return { code: readFileSync(id, 'utf8').replace(/^\/\/# sourceMappingURL=.*$/gm, ''), map: null }
	},
}

const workers = (miniflare = {}) => [
	dropDependencySourcemaps,
	cloudflareTest({
		wrangler: { configPath: './wrangler.jsonc' },
		miniflare: { bindings: { API_TOKEN: 'test-token', SERVICE_MODE: 'read-only', SYNC_INTERVAL_MINUTES: '15', ROWS_BUDGET: '70000' }, ...miniflare }, // pinned, so switching the deploy's mode, interval or budget in wrangler.jsonc leaves the tests as they are
	}),
]

// Every fetch the Worker makes, and so every WebSocket Baileys opens through the ws shim, ends here and never leaves the machine.
const noNetwork = { outboundService: () => new Response(null, { status: 502, statusText: 'unit tests have no network', headers: { Connection: 'close' } }) } // without close, a refused WebSocket upgrade hung the next request to that host

// The pool ignores wrangler's `alias`, so projects that load the gateway repeat it here.
// The shim project has no alias: its globalSetup needs the real `ws` on the Node side.
const gatewayAliases = [
	{ find: /^ws$/, replacement: path('./src/wa/ws-shim.ts') },
	{ find: /^whatsapp-rust-bridge$/, replacement: path('./src/gen/rust-bridge.js') },
]

// A file that mocks a module needs the module loaded fresh, or another file's copy is used and the mock never applies.
const mocksAModule = readdirSync(path('test'), { recursive: true, encoding: 'utf8' })
	.filter((file) => file.endsWith('.test.ts') && /\bvi\.(do)?[mM]ock\(/.test(readFileSync(path(`test/${file}`), 'utf8')))
	.map((file) => `test/${file}`)
const NEEDS_FRESH_MODULES = [...mocksAModule, 'test/buffer-shim.test.ts', 'test/protobuf-check.test.ts'] // the last two remove and reinstall a shim the Account installs once

export default defineConfig({
	test: {
		coverage: {
			provider: 'istanbul', // the Workers pool cannot use v8 coverage
			include: ['src/**/*.ts'],
			exclude: ['src/gen/**'],
			reporter: ['text'],
			thresholds: { lines: 100, functions: 100, statements: 100, branches: 100 },
		},
		projects: [
			{
				plugins: [workers()],
				test: {
					name: 'unit-shim',
					include: ['test/ws-shim.test.ts'],
					globalSetup: ['./test/ws-server.global-setup.ts'],
				},
			},
			{
				plugins: [workers(noNetwork)],
				resolve: { alias: gatewayAliases },
				test: {
					name: 'unit-gateway',
					include: ['test/**/*.test.ts'],
					exclude: ['test/ws-shim.test.ts', 'test/handshake.test.ts', 'test/cli/**', ...NEEDS_FRESH_MODULES],
					setupFiles: ['./test/production-limits.ts', './test/fresh-file.ts'],
					isolate: false, // files share one module graph: loading the Worker again for each file was most of the run
					testTimeout: 30_000, // the first request cold-starts the Worker
				},
			},
			{
				plugins: [workers(noNetwork)],
				resolve: { alias: gatewayAliases },
				test: {
					name: 'unit-isolated',
					include: NEEDS_FRESH_MODULES,
					setupFiles: ['./test/production-limits.ts'],
					testTimeout: 30_000,
				},
			},
			{
				test: { name: 'unit-cli', include: ['test/cli/**/*.test.ts'], environment: 'node', testTimeout: 30_000 }, // reads the registry in Node to check the CLI's checked-in spec; a route test passed 5 s once on a loaded machine
			},
			{
				plugins: [workers()],
				resolve: { alias: gatewayAliases },
				test: { name: 'canary', include: ['test/handshake.test.ts'], setupFiles: ['./test/production-limits.ts'], testTimeout: 60_000 },
			},
		],
	},
})
