import { resolve } from 'node:path'
import { cloudflareTest } from '@cloudflare/vitest-pool-workers'
import { defineConfig } from 'vitest/config'

const path = (relative: string) => resolve(import.meta.dirname, relative)

const workers = () =>
	cloudflareTest({
		wrangler: { configPath: './wrangler.jsonc' },
		miniflare: { bindings: { API_TOKEN: 'test-token', SERVICE_MODE: 'read-only' } }, // pinned, so switching the deploy's mode in wrangler.jsonc leaves the tests as they are
	})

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
			exclude: ['src/gen/**', 'src/**/*.generated.ts'],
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
				plugins: [workers()],
				resolve: { alias: gatewayAliases },
				test: {
					name: 'unit-gateway',
					include: ['test/**/*.test.ts'],
					exclude: ['test/store/**', 'test/ws-shim.test.ts', 'test/handshake.test.ts'],
					setupFiles: ['./test/production-limits.ts'],
					testTimeout: 30_000, // the first request cold-starts the Worker
				},
			},
			{
				plugins: [workers()],
				resolve: { alias: gatewayAliases },
				test: { name: 'canary', include: ['test/handshake.test.ts'], setupFiles: ['./test/production-limits.ts'], testTimeout: 60_000 },
			},
			{
				plugins: [workers()],
				resolve: { alias: gatewayAliases },
				test: { name: 'unit-store', include: ['test/store/*.test.ts'] },
			},
		],
	},
})
