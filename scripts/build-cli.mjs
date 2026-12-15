// Bundles cli/ into one self-contained file the Worker serves at /wa.mjs, and into src/gen/cli-bundle.ts, which the Worker imports.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))

/** A short hash of every file the bundle is made from, so the id needs no git and no network: the same sources give the same id. */
export function buildIdOf(cliDir) {
  const hash = createHash('sha256')
  for (const name of readdirSync(cliDir).filter((file) => /\.(mjs|json)$/.test(file)).sort()) hash.update(`${name}\0`).update(readFileSync(`${cliDir}/${name}`)).update('\0')
  return hash.digest('hex').slice(0, 12)
}

/** Returns `{ code, id }`. Same input, same bytes. */
export async function buildCli(cliDir = `${root}cli`) {
  const id = buildIdOf(cliDir)
  const spec = readFileSync(`${cliDir}/spec.json`, 'utf8')
  const virtual = {
    'spec.mjs': `export const SPEC = ${JSON.stringify(JSON.parse(spec))}`, // the checkout reads the file; the bundle carries it
    'build.mjs': `export const BUILD = ${JSON.stringify(id)}`,
  }
  const result = await build({
    entryPoints: [`${cliDir}/wa.mjs`],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    legalComments: 'none',
    banner: { js: `// wa build ${id}: served by the service it talks to, at /wa.mjs` },
    logLevel: 'silent',
    plugins: [
      {
        name: 'virtual',
        setup(b) {
          b.onResolve({ filter: /^\.\/(spec|build)\.mjs$/ }, (args) => ({ path: args.path.slice(2), namespace: 'wa-virtual' }))
          b.onLoad({ filter: /.*/, namespace: 'wa-virtual' }, (args) => ({ contents: virtual[args.path], loader: 'js' }))
        },
      },
    ],
  })
  return { code: result.outputFiles[0].text, id }
}

function writeIfChanged(path, content) { // `wrangler dev` watches src/, so an unconditional write would rebuild forever
  if (existsSync(path) && readFileSync(path, 'utf8') === content) return false
  writeFileSync(path, content)
  return true
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { code, id } = await buildCli()
  const out = `${root}src/gen`
  mkdirSync(out, { recursive: true })
  const wrote = [
    writeIfChanged(`${out}/wa.mjs`, code),
    writeIfChanged(`${out}/cli-bundle.ts`, `export const CLI_BUILD = ${JSON.stringify(id)}\nexport const CLI_SOURCE = ${JSON.stringify(code)}\n`),
  ]
  console.log(`wa.mjs ${Buffer.byteLength(code)} bytes, build ${id}, ${wrote.some(Boolean) ? 'written' : 'unchanged'}`)
}
