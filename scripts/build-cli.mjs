// Bundles cli/ into one self-contained file the Worker serves at /wa.mjs, and into src/gen/cli-bundle.ts, which the Worker imports.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))

export const ID_PLACEHOLDER = '@@WA_BUILD_ID@@'

/** The id of a bundle: a short hash of its bytes with the placeholder where the id goes, so a change to the sources, this script or esbuild changes it. */
export const idOf = (template) => createHash('sha256').update(template).digest('hex').slice(0, 12)

/** Returns `{ code, id }`. Same input, same bytes, wherever the sources live and whatever the working directory. `options` is for tests. */
export async function buildCli(cliDir = `${root}cli`, options = {}) {
  const id = ID_PLACEHOLDER
  const spec = readFileSync(`${cliDir}/spec.json`, 'utf8')
  const virtual = {
    'spec.mjs': `export const SPEC = ${JSON.stringify(JSON.parse(spec))}`, // the checkout reads the file; the bundle carries it
    'build.mjs': `export const BUILD = ${JSON.stringify(id)}`,
  }
  const result = await build({
    entryPoints: [`${cliDir}/wa.mjs`],
    absWorkingDir: cliDir, // esbuild names each module in a comment relative to this, so no folder above cli/ reaches the file
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    legalComments: 'none',
    banner: { js: `// wa build ${id}: served by the service it talks to, at /wa.mjs` },
    logLevel: 'silent',
    ...options,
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
  const template = result.outputFiles[0].text
  if (template.split(ID_PLACEHOLDER).length !== 3) throw new Error('the bundle must hold the id placeholder twice: in the banner and in build.mjs')
  const stamped = idOf(template)
  return { code: template.replaceAll(ID_PLACEHOLDER, stamped), id: stamped }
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
    writeIfChanged(`${out}/cli-bundle.ts`, `export const CLI_BUILD = ${JSON.stringify(id)}\nexport const CLI_SHA256 = ${JSON.stringify(createHash('sha256').update(code).digest('hex'))}\nexport const CLI_SOURCE = ${JSON.stringify(code)}\n`),
  ]
  console.log(`wa.mjs ${Buffer.byteLength(code)} bytes, build ${id}, ${wrote.some(Boolean) ? 'written' : 'unchanged'}`)
}
