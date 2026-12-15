// A stand-in for `wrangler`, used only by scripts/setup.test.mjs. `fakeWrangler` answers as wrangler would and changes `world`: the accounts the
// login reaches, each account's Workers with their secrets, and the failure the next call meets. `world.history` is the truth the tests judge by,
// kept apart from the installer's files: for each Worker, whether it was someone else's (`foreign`), made by a deploy of this checkout to a free
// name (`created`), adopted by a person who typed its name (`adopted`), or given a pair by such a person's rotate (`rotated`). Run as a script, it
// keeps the world in FAKE_WRANGLER_DIR/world.json and records every call, with its stdin and environment, in calls.jsonl.
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** wrangler's order (`getActiveAccountId`): wrangler.jsonc's account_id, then CLOUDFLARE_ACCOUNT_ID, then the selection it cached at its last login. */
export const accountOf = (world, env, root) => /"account_id"\s*:\s*"([^"]*)"/.exec(root ? readFileSync(join(root, 'wrangler.jsonc'), 'utf8') : '')?.[1] ?? env.CLOUDFLARE_ACCOUNT_ID ?? world.cached ?? world.accounts[0]?.id

export const CLI_BODY = 'console.log("wa")\n'

export function fakeWrangler(world, args, env, root) {
	const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
	const answer = (code, stdout = '', stderr = '') => ({ code, stdout, stderr })
	const [command, sub] = args
	if (command === 'whoami') return world.loggedIn ? answer(0, JSON.stringify({ loggedIn: true, accounts: world.accounts })) : answer(1, '', 'not authenticated')
	const account = accountOf(world, env, root)
	const workers = (world.workers[account] ??= {})
	const name = flag('--name')
	if (command === 'deployments' && sub === 'list') {
		if (world.listFails) return answer(1, '', world.listFails)
		return workers[name] ? answer(0, '[]') : answer(1, '', `A request to the Cloudflare API failed. This Worker does not exist on your account. [code: ${world.missingCode ?? 10007}]`)
	}
	if (command === 'versions' && sub === 'list') {
		if (world.versionsFail) return answer(1, '', world.versionsFail)
		return workers[name] ? answer(0, JSON.stringify((workers[name].versions ?? []).slice(-10), null, 2)) : answer(1, '', 'This Worker does not exist on your account. [code: 10007]')
	}
	if (command === 'deploy') {
		const secretsFile = flag('--secrets-file')
		if (world.deployFails === 'subdomain') return answer(1, '', 'You need to register a workers.dev subdomain before publishing to workers.dev')
		if (world.deployFails && world.deployFails !== 'after-upload') return answer(1, '', world.deployFails)
		if (!secretsFile && !workers[name]?.secrets.API_TOKEN) return answer(1, '', 'The following required secrets have not been set: API_TOKEN')
		if (workers[name]?.changed && args.includes('--strict')) return answer(1, '', '▲ [WARNING] You are about to upload a Worker that was last updated via the script API.\n✘ [ERROR] Aborting the upload operation because of conflicts. To override and upload anyway, remove the `--strict` flag')
		if (workers[name]) delete workers[name].changed // without --strict and a terminal, wrangler says yes to its own warning
		if (!workers[name]) ((world.history ??= {})[account] ??= {})[name] = 'created'
		workers[name] ??= { secrets: {} }
		if (secretsFile) for (const line of readFileSync(secretsFile, 'utf8').split('\n').filter(Boolean)) workers[name].secrets[line.split('=')[0]] = line.slice(line.indexOf('=') + 1)
		workers[name].vars = args.filter((arg, i) => args[i - 1] === '--var')
		workers[name].versions = [...(workers[name].versions ?? []), { id: `v${workers[name].versions?.length ?? 0}`, annotations: flag('--tag') ? { 'workers/tag': flag('--tag') } : {} }]
		workers[name].cli = world.build ?? CLI_BODY
		if (root) { // wrangler.jsonc's build.command writes the bundle the deploy uploads, with its digest
			mkdirSync(join(root, 'src', 'gen'), { recursive: true })
			writeFileSync(join(root, 'src', 'gen', 'cli-bundle.ts'), `export const CLI_SHA256 = "${createHash('sha256').update(workers[name].cli).digest('hex')}"\n`)
		}
		workers[name].deploys = (workers[name].deploys ?? 0) + 1
		if (world.deployFails === 'after-upload') return answer(1, `Uploaded ${name}\n`, 'The connection was reset before the triggers were deployed') // Cloudflare took it; wrangler reports a failure
		return answer(0, `Uploaded ${name}\n${world.quiet ? `No targets deployed for ${name}\n` : `Deployed ${name} triggers\n  https://${name}.${world.subdomains[account]}.workers.dev\n`}`)
	}
	return answer(2, '', `fake wrangler: unexpected ${args.join(' ')}`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const dir = process.env.FAKE_WRANGLER_DIR
	const world = JSON.parse(readFileSync(join(dir, 'world.json'), 'utf8'))
	const args = process.argv.slice(2)
	const secretsFile = args.includes('--secrets-file') ? args[args.indexOf('--secrets-file') + 1] : undefined
	const call = { args, stdin: readFileSync(0, 'utf8'), env: process.env, secretsFile: secretsFile && { mode: (statSync(secretsFile).mode & 0o777).toString(8), content: readFileSync(secretsFile, 'utf8') } }
	appendFileSync(join(dir, 'calls.jsonl'), JSON.stringify(call) + '\n')
	if (world.hangOnDeploy && args[0] === 'deploy') await new Promise((resolve) => setTimeout(resolve, 5_000)) // a deploy still running when the setup is stopped
	const { code, stdout, stderr } = fakeWrangler(world, args, process.env, process.cwd())
	writeFileSync(join(dir, 'world.json'), JSON.stringify(world))
	process.stdout.write(stdout)
	process.stderr.write(stderr)
	process.exit(code)
}
