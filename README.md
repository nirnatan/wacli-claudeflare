# wacli-claudeflare

A WhatsApp service you run on your own Cloudflare account. It keeps a copy of your WhatsApp chats and messages and lets an AI agent read them over REST, a small command-line client or MCP. It is built on [Baileys](https://github.com/WhiskeySockets/Baileys) and runs on Cloudflare's Free plan.

## What this is, and what it is not

- **It is an unofficial WhatsApp client.** It links to your phone as a "linked device", the way WhatsApp Web does, but it is not made or approved by WhatsApp. Baileys' own README says it is not affiliated with WhatsApp and that its maintainers do not condone use that breaks WhatsApp's Terms of Service. WhatsApp can limit or ban a number it detects using an unofficial client. Use a number you can afford to lose, or accept the risk.
- **It reads by default.** Sending starts off. The agent's key can read and sync, and it cannot pair or unlink. It can send a text only if it is a generated key you made able to send, and only after you turn sending on from the Sending card on the default account's page: to the chats you list for that key, or, if you choose, to any chat.
- **It is one account.** One Durable Object holds one WhatsApp account. It is not a multi-user product.
- **It still tells senders their messages were delivered,** because a connected device acknowledges what it receives. `AGENTS.md` ("Service mode") has the details.

## What you need

- A Cloudflare account on the Free plan, and a `workers.dev` subdomain registered on it (Cloudflare dashboard, Workers & Pages, "Your subdomain").
- Node 22 or later, pnpm 11 (`npm install --global pnpm@11`, or `corepack enable`), and `git`.
- A phone with WhatsApp.
- A terminal, or an AI agent you trust with your Cloudflare login. An agent runs the setup with `--yes`, which installs on a free name or deploys to the Worker this checkout owns, and prints the account and the Worker name before it deploys. Adopting a Worker, rotating the secrets of an adopted one, and replacing changes someone made to your Worker outside this checkout take you typing the Worker's name in your own terminal. Typing the name is a confirmation, not proof that a person typed it: an agent can drive a terminal. So the setup refuses those steps under `--yes`, without a terminal, and wherever CI or one of wrangler's own signs of an AI agent is set (`CLAUDECODE`, `CODEX_THREAD_ID` and the others wrangler checks). An agent it does not recognise is not stopped by this. The setup hides from wrangler that an agent runs it, because wrangler otherwise registers a `workers.dev` subdomain on its own, named after the folder; without a subdomain the deploy stops and says where to register one.

macOS and Linux are the tested systems. Windows is untested.

## Install

```
git clone <this repository> wacli-claudeflare
cd wacli-claudeflare
pnpm install --frozen-lockfile
pnpm exec wrangler login
pnpm run setup
```

`pnpm run setup` checks your login, asks for a Worker name (it refuses one already in use on your account), makes two secrets, deploys, waits for the Worker to answer and checks it: first `/ui`, `/llms.txt` and `/wa.mjs`, then both keys, sent only to the address the deploy printed. It ends by printing your address. After a failure it prints a `Next:` line with the command to run. Usually that is the same command again: it sends the same secrets again and checks again, whether or not Cloudflare took the failed deploy.

Options go right after the script name, with no `--` (pnpm would pass it on), for example `pnpm run setup --name my-whatsapp --interval 30`:

| Option | Meaning |
|---|---|
| `--name` | The Worker's name. It becomes part of the address. |
| `--interval` | Minutes between syncs, 1 to 1440 (default 15). An interval saved on the account page overrides it for that account. The page also sets sleeping hours, when no scheduled sync runs. |
| `--budget` | Rows a day the sync may write, 2001 to 100000 (default 70000; Cloudflare allows 100,000 for the whole account). |
| `--update` | Deploy the current code to the Worker this checkout owns, keeping its secrets. |
| `--rotate` | Make two new secrets and set them. For an adopted Worker it asks you to type the name in your own terminal, each time until one rotate completes. |
| `--adopt` | Record an existing Worker as this checkout's, deploying nothing (see "Adopt"). You type its name in your own terminal; refused where an agent or CI shows. |
| `--url` | Where to run the public checks when no address is known. The keys are never sent there. |
| `--yes` | Confirm without asking. Required when there is no terminal. |
| `--dry-run` | Print what it would do and reach nothing. |

Your choices are saved in `.install/` (ignored by git). `.install/install.json` is what makes a Worker this checkout's: the setup deploys only to a free name or to the Worker that file names, on the account it names. Every wrangler call after the login check is told that account, and a `wrangler.jsonc` whose `account_id` names another account is refused. Every deploy carries this install's tag (`setup-<id>`), so a deploy that failed but landed can be told from a Worker someone else made under the same name. They are not in `wrangler.jsonc`, so a later `git pull` never conflicts. Every deploy prints the three settings it sends, and a run that would change one asks first. One checkout holds one install: for a second Worker, use a second clone.

## Pair your phone

Open `https://<name>.<your-subdomain>.workers.dev/ui`. The setup printed it. Sign in with the page password, which is `API_TOKEN` in `.install/secrets.env`, or through Cloudflare Access if you turned it on ([below](#sign-in-with-cloudflare-access-instead-of-the-password)). Choose a QR code or a pairing code, and in WhatsApp on your phone open Settings, Linked devices, Link a device. The first sync starts within one sync interval (15 minutes by default), or sooner if an agent asks for one.

## Connect an agent

Give the agent one address: `https://<name>.<your-subdomain>.workers.dev/llms.txt`. It tells the agent how to download the `wa` command-line client from your Worker and what to ask you for.

The agent needs its key. The key is the one line of `.install/agent-token`. Give it to the agent through its host's secret or environment setting, as `WA_TOKEN`. Never paste it into a chat.

You can also make the key on the pages. Sign in, open the default account's page and press "Make a key" under "API keys" and give it a name. It is shown once, so copy it then. Make one key for each agent you connect: the same section rotates a key (its old secret stops working within 30 seconds) or revokes it without touching the others, up to 20 keys. Leave "What this key may send" at "Nothing" unless the agent must send: an agent that can send can be told to by a message it reads. "Text, to the chats I list for it" limits that to the chats you add to the key's list on the same page (it starts empty). "Text, to any chat" has no such limit, and the page marks it in red. The service also allows at most 20 sends an hour for a key and 100 a day for all keys. `AGENT_TOKEN` still works beside it.

A generated key is kept apart from the Worker's secrets. Rotating them with `pnpm run setup --rotate` does not end it, and unlinking WhatsApp does not delete it. Revoke it on the pages.

For an MCP client, the endpoint is `https://<name>.<your-subdomain>.workers.dev/v1/accounts/default/mcp`, with the header `Authorization: Bearer <the agent key>`, set in the client's settings and not typed on a command line.

## Change the page password

The setup makes a random page password, `API_TOKEN` in `.install/secrets.env`, and that is how you first sign in. Sign in, open the default account's page and use "Page password": give the current password and a new one of at least 12 characters, twice. Saving signs this browser in again and ends every other session within 30 seconds.

After the first change, `API_TOKEN` no longer signs in to the pages. It still guards the handshake diagnostic, and it is the agent's key while `AGENT_TOKEN` is unset. Write the new password down. If you lose it, replace the page password secret: `pnpm run setup --rotate` (or `pnpm exec wrangler secret put API_TOKEN`) resets the pages to sign in with the new `API_TOKEN`, and ignores a password or Cloudflare setting saved on the pages. Nothing is deleted, and the next save overwrites it. This does not touch the agent's key.

Wrong guesses are slowed: five attempts are free, then each waits twice as long as the last, up to 30 seconds. A stranger who retries the moment each wait ends can keep password sign-in refused for as long as they keep at it. Signing in through Cloudflare (below) gets round that.

## Turn on Cloudflare sign-in from the pages

Instead of editing the Worker's settings, you can turn Cloudflare Access on from the same page, under "Sign in with Cloudflare":

1. Create the Access application first, as in steps 1 and 2 below: one path, `<name>.<your-subdomain>.workers.dev/ui`, and a policy that allows only you.
2. Open the pages through that application and sign in with the password.
3. Fill in the team domain and the application's audience tag, and the emails that may sign in if you want a list. Press "Turn on Cloudflare sign-in".

It saves only if this request already carries a valid Access token for those settings, so a wrong value is not saved. Once it is on, the password no longer signs in. "Turn off Cloudflare sign-in" (with its box ticked) returns the pages to the password. Settings in the Worker (below) win over these and cannot be turned off from the page. If the Access application is deleted or recreated after you turn it on, replace the page password secret (see "Change the page password") to get back to the password sign-in.

## Sign in with Cloudflare Access from the Worker's settings

By default the pages take the page password. You can have Cloudflare sign you in instead. When you turn this on, the password sign-in closes and a request is signed in only if it carries a valid Cloudflare Access token. Nothing changes until you set both settings below.

Cloudflare Zero Trust has a free plan, and it asks for payment details when you sign up. The owner of this repository was told this and chose to use it, because the plan is free. If you do not want to give payment details, keep the password.

1. In the Cloudflare dashboard, open Zero Trust and create a self-hosted Access application. Give it the one path `<name>.<your-subdomain>.workers.dev/ui`, and a policy that allows only you. Leave every other path outside it: `/v1/...` (the API and MCP), `/wa.mjs` and `/llms.txt` take the agent's key, not an Access login.
2. Copy two values: your team domain (`<team>.cloudflareaccess.com`) and the application's AUD tag (on the application's overview page).
3. Set them as secrets, one at a time, so neither is typed on a command line: `pnpm exec wrangler secret put ACCESS_TEAM_DOMAIN`, then `pnpm exec wrangler secret put ACCESS_AUD`. If wrangler refuses because the newest version is not the deployed one, read "Auth" in `AGENTS.md` first.
4. Recommended: set `ACCESS_EMAILS` the same way, to a comma-separated list of the emails that may sign in (`you@example.com,partner@example.com`). Whoever is signed in can pair and unlink your WhatsApp, and without this list every email your Access policy lets through is accepted, so a loosened policy is enough to hand over the account. Emails are compared without regard to case. A list with an entry that has no `@`, or a list set without the two Access settings, closes the pages.
5. Check: `GET /v1/version` with a bearer reads `pages: { mode: "access" }`. A value that is malformed, or only one of the two set, reads `misconfigured` and the pages stay closed.

Things to know:

- `pnpm run setup` does not set Access. After you turn it on, `--update` and `--rotate` still deploy, then report that `/ui` did not answer 200 (it now answers 403 without a token).
- The settings belong to the deploy that holds them. A Preview deployment keeps the password sign-in unless you set the same settings for it too.
- If sign-in fails, remove the settings to return to the password.

Not verified against a live Access application: that an application on one path of a `workers.dev` host delivers its token to the Worker, what a client that is not a browser gets, and the sign-out link (`/cdn-cgi/access/logout`). **Check the first one before anything else.** Cloudflare may only let Access cover a whole `workers.dev` host. Then the API, the MCP endpoint, `/wa.mjs` and `/llms.txt` would be blocked for the agent too. If that happens, remove the Access application and the settings, which restores everything, and report it.

## What the Free plan limits

Numbers and sources are in `PLAN.md` ("Free tier budget").

- **100,000 Worker requests a day.** Past it, Cloudflare refuses requests until 00:00 UTC.
- **100,000 rows written a day, for the whole account.** Syncing writes them. A sync does not start with fewer than 2,000 rows left in `--budget`, and the day's last one stops when it passes the budget. It resumes after 00:00 UTC.
- **5,000,000 rows read a day.** An agent that searches in a loop can use it. Past it, reads fail until 00:00 UTC.
- **10 ms of CPU for each request to the Worker.** Ordinary requests use 0 to 5 ms. An occasional request over it is tolerated, and a Worker that is over all the time is stopped.
- **0.5 GB of logs a day.** The service writes a few hundred small lines.

Nothing here needs a payment method.

## Update

```
git pull
pnpm install --frozen-lockfile
pnpm run setup --update
```

`--update` deploys the new code and keeps your secrets and your data.

## Adopt

If you installed from another clone, or lost `.install/`, this checkout does not own your Worker, and the setup refuses to deploy to it, with every flag. To make it this checkout's, run, in your own terminal:

```
pnpm run setup --adopt --name <name>
```

It asks you to type the name, records the Worker in `.install/install.json`, and deploys nothing. It is refused under `--yes`, without a terminal, and where CI or an agent's variable is set: run it yourself, outside the agent. Cloudflare is only read. Afterwards `--update` deploys this checkout's code and sends no secret: the Worker keeps its own, and this checkout does not hold them, so the checks after a deploy skip the keys and say so. To hold a pair here, run `pnpm run setup --rotate` in your own terminal: it replaces both secrets on the Worker. A secrets file left in `.install/` without a record is moved aside to a `.unused-...` name, never sent and never deleted.

## What the setup never does

Unless you edit the files in `.install/` by hand:

- Deploy to a Worker that exists and that `.install/install.json` does not name, or one it names whose first deploy is not known to have landed there (wrangler said so, or the Worker carries this install's tag). No flag does it.
- Send a secrets file to a Worker this checkout did not create, unless you typed its name for a `--rotate`.
- Overwrite changes made to your Worker in the dashboard, through the API, or with a secret one of the settings would replace, unless you typed its name to replace them: wrangler runs with `--strict`.
- Send a key anywhere but the Worker's own `https://<name>.<subdomain>.workers.dev` address, and only after `/ui` and `/llms.txt` answered there and `/wa.mjs` was this checkout's own build. A custom domain is not supported. Redirects are not followed.
- Print a secret, put one on a command line, or give wrangler one in its environment.
- Delete a secrets file, or write anything under `--dry-run`.

What remains: if a Worker this checkout installed is deleted and someone on your account makes a new one under the same name, the next `--update` deploys over it (and a `--rotate` replaces its secrets), because nothing tells the two apart once a deploy has landed. And wrangler still answers yes on its own when a Worker's last deployment was split across versions (a gradual deployment); `--strict` does not cover that question.

## Remove

1. Open `/ui` and unlink the phone. If that fails, remove the device in WhatsApp on your phone (Settings, Linked devices).
2. `pnpm exec wrangler delete --name <name>`. This deletes the Worker. Treat its database as gone with it (every stored chat, message and the WhatsApp session) and do not count on getting it back. Whether Cloudflare erases the stored data at once has not been checked.
3. `rm -rf .install`.

## Secrets

- `.install/secrets.env` holds `API_TOKEN` (the page password) and `AGENT_TOKEN` (the agent's key). `.install/agent-token` holds the agent key alone. The folder is mode 700 and the files 600. Nothing else holds them but Cloudflare.
- The setup never prints a secret and never passes one on a command line.
- To replace both: `pnpm run setup --rotate`. It signs you out of `/ui`, resets a page password or Cloudflare sign-in you set on the pages, and the old agent key stops working. Give the agent the new one.
- Give an agent only `.install/agent-token`, or its content through the agent's secret setting. `.install/secrets.env` holds the page password and is yours alone.
- Anyone who holds `API_TOKEN` can pair and unlink the account (until you turn on Cloudflare Access, which closes the password sign-in; the secret still guards the handshake diagnostic and the pre-split agent key). Anyone who holds `AGENT_TOKEN` can read every stored message.

## Privacy

- **Stored:** your contacts, chats, message text and metadata, and each message in its protobuf form without thumbnails, in the Worker's Durable Object database on your Cloudflare account. Also the WhatsApp session keys. Media files are not stored.
- **Logs:** Workers Logs keep structured lines for seven days. They hold no message text, names, JIDs or phone numbers. Cloudflare's own request log holds the URL path, so the service keeps ids and search words out of URLs.
- **Who can read it:** you, anyone with access to your Cloudflare account, and Cloudflare. An agent with the agent key reads everything it asks for, and the company that runs the agent's model sees what it reads. Messages come from other people and can try to instruct the agent. The agent cannot pair or unlink, and cannot send unless you made its key able to.

## More

- `AGENTS.md` is for developers: the layout, the test gate and what each part taught.
- `PLAN.md` is the roadmap and the Free plan budget.
- `cli/README.md` documents the `wa` command-line client.
- This repository is private and has no licence yet. `PLAN.md` ("Deploy your own") lists what is left before it could be public.
- Licences (not legal advice): the Worker bundle that a deploy builds includes `libsignal` 6.0.0, which is GPL-3.0. A deploy from source builds that bundle in your own Cloudflare account. Whoever hands a built bundle to others takes on the GPL's duties for it.
