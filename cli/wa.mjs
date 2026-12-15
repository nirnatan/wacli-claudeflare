#!/usr/bin/env node
import { BUILD } from './build.mjs'
import { run } from './main.mjs'

for (const stream of [process.stdout, process.stderr]) stream.on('error', (error) => { if (error.code !== 'EPIPE') throw error }) // `| head` closes the pipe early
process.exitCode = await run(process.argv.slice(2), { env: process.env, platform: process.platform, stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, fetch: globalThis.fetch, build: BUILD })
