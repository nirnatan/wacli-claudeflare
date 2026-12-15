import { createServer } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const TOKEN = 'test-token-0123456789abcdef0123456789abcdef'

/** A loopback server that records every request and answers with `reply(request)`, or never when it returns `null`. */
export async function startStub(reply) {
  const requests = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const request = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') }
      requests.push(request)
      const answer = reply(request)
      if (answer === null) return
      res.writeHead(answer.status ?? 200, { 'Content-Type': 'application/json', ...answer.headers })
      res.end(answer.body ?? '{}')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  server.unref()
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve) }) }
}

/** Runs the CLI in this process with its streams collected. */
export async function runCli(run, argv, { env = {}, fetch = globalThis.fetch, stdin = { isTTY: false, async *[Symbol.asyncIterator]() {} }, platform = process.platform } = {}) {
  const out = { stdout: '', stderr: '' }
  const ctx = { env: { XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'wa-cli-test-')), ...env }, platform, stdin, fetch, stdout: { write: (text) => { out.stdout += text } }, stderr: { write: (text) => { out.stderr += text } } }
  const exit = await run(argv, ctx)
  return { ...out, exit, ctx }
}

export const stdinOf = (text) => ({ isTTY: false, async *[Symbol.asyncIterator]() { yield Buffer.from(text) } })
