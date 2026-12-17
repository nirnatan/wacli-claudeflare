import { resolve } from 'node:path'
import { cloudflareTest } from '@cloudflare/vitest-pool-workers'
import { defineConfig } from 'vitest/config'

const path = (relative: string) => resolve(import.meta.dirname, relative)

const workers = (miniflare = {}) =>
	cloudflareTest({
		wrangler: { configPath: './wrangler.jsonc' },
		miniflare: { bindings: { API_TOKEN: 'test-token', SERVICE_MODE: 'read-only', SYNC_INTERVAL_MINUTES: '15', ROWS_BUDGET: '70000' }, ...miniflare }, // pinned, so switching the deploy's mode, interval or budget in wrangler.jsonc leaves the tests as they are
	})

// Every fetch the Worker makes, and so every WebSocket Baileys opens through the ws shim, ends here and never leaves the machine.
const noNetwork = { outboundService: () => new Response(null, { status: 502, statusText: 'unit tests have no network', headers: { Connection: 'close' } }) } // without close, a refused WebSocket upgrade hung the next request to that host

// The pool ignores wrangler's `alias`, so projects that load the gateway repeat it here.
// The shim project has no alias: its globalSetup needs the real `ws` on the Node side.
const gatewayAliases = [
	{ find: /^ws$/, replacement: path('./src/wa/ws-shim.ts') },
	{ find: /^whatsapp-rust-bridge$/, replacement: path('./src/gen/rust-bridge.js') },
]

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
					exclude: ['test/ws-shim.test.ts', 'test/handshake.test.ts', 'test/cli/**'],
					setupFiles: ['./test/production-limits.ts'],
					testTimeout: 30_000, // the first request cold-starts the Worker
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
