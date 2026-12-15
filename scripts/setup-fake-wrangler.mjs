// A stand-in for `wrangler`, used only by scripts/setup.test.mjs. State lives in the directory named by FAKE_WRANGLER_DIR:
// `world.json` (what the account holds, and how the next deploy behaves) and `calls.jsonl` (every call, for the test to read).
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = process.env.FAKE_WRANGLER_DIR
const worldPath = join(dir, 'world.json')
const world = JSON.parse(readFileSync(worldPath, 'utf8'))
const args = process.argv.slice(2)
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
const secretsFile = flag('--secrets-file')
const call = { args, stdin: readFileSync(0, 'utf8'), env: Object.keys(process.env).filter((key) => key.endsWith('_TOKEN')), log: process.env.WRANGLER_LOG ?? null, sanitize: process.env.WRANGLER_LOG_SANITIZE ?? null }
if (secretsFile) {
	call.secretsFile = { path: secretsFile, mode: (statSync(secretsFile).mode & 0o777).toString(8), content: readFileSync(secretsFile, 'utf8') }
}
appendFileSync(join(dir, 'calls.jsonl'), JSON.stringify(call) + '\n')

const finish = (code, out = '', err = '') => {
	writeFileSync(worldPath, JSON.stringify(world))
	process.stdout.write(out)
	process.stderr.write(err)
	process.exit(code)
}

const [command, sub] = args
if (command === 'whoami') {
	if (!world.loggedIn) finish(1, '', 'not authenticated')
	finish(0, JSON.stringify({ loggedIn: true, accounts: world.accounts ?? [{ id: 'a'.repeat(32), name: 'x' }] }))
}
if (command === 'deployments' && sub === 'list') {
	const name = flag('--name')
	if (world.listFails) finish(1, '', world.listFails)
	if (!world.workers[name]) finish(1, '', 'A request to the Cloudflare API failed. This Worker does not exist on your account. [code: 10007]')
	finish(0, '[]')
}
if (command === 'deploy') {
	const name = flag('--name')
	if (world.deployFails === 'subdomain') finish(1, '', 'You need to register a workers.dev subdomain before publishing to workers.dev')
	if (world.deployFails && world.deployFails !== 'after-upload') finish(1, '', world.deployFails)
	if (!world.workers[name] && !secretsFile) finish(1, '', 'The following required secrets have not been set: API_TOKEN')
	world.workers[name] ??= { secrets: {} }
	if (secretsFile) {
		for (const line of readFileSync(secretsFile, 'utf8').split('\n').filter(Boolean)) world.workers[name].secrets[line.split('=')[0]] = line.slice(line.indexOf('=') + 1)
	}
	world.workers[name].vars = args.flatMap((arg, i) => (args[i - 1] === '--var' ? [arg] : []))
	world.workers[name].deploys = (world.workers[name].deploys ?? 0) + 1
	if (world.deployFails === 'after-upload') finish(1, `Uploaded ${name}\n`, 'The connection was reset before the triggers were deployed') // Cloudflare took it; wrangler reports a failure
	finish(0, `Uploaded ${name}\nDeployed ${name} triggers\n  https://${name}.${world.subdomain ?? 'someone'}.workers.dev\n`)
}
finish(2, '', `fake wrangler: unexpected ${args.join(' ')}`)
