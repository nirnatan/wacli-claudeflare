# wacli-claudeflare

A WhatsApp service you run on your own Cloudflare account. It keeps a copy of your WhatsApp chats and messages and lets an AI agent read them over REST, a small command-line client or MCP. It is built on [Baileys](https://github.com/WhiskeySockets/Baileys) and runs on Cloudflare's Free plan.

## What this is, and what it is not

- **It is an unofficial WhatsApp client.** It links to your phone as a "linked device", the way WhatsApp Web does, but it is not made or approved by WhatsApp. Baileys' own README says it is not affiliated with WhatsApp and that its maintainers do not condone use that breaks WhatsApp's Terms of Service. WhatsApp can limit or ban a number it detects using an unofficial client. Use a number you can afford to lose, or accept the risk.
- **It reads by default.** `SERVICE_MODE` is `read-only`. The agent's key can read and sync, and it cannot pair, unlink or send. No send command exists yet.
- **It is one account.** One Durable Object holds one WhatsApp account. It is not a multi-user product.
- **It still tells senders their messages were delivered,** because a connected device acknowledges what it receives. `AGENTS.md` ("Service mode") has the details.

## What you need

- A Cloudflare account on the Free plan, and a `workers.dev` subdomain registered on it (Cloudflare dashboard, Workers & Pages, "Your subdomain").
- Node 22 or later, and `git`.
- A phone with WhatsApp.
- A terminal you run the install in yourself. Do not hand the install to an AI agent: when wrangler detects that an agent runs it and the account has no `workers.dev` subdomain yet, it registers one on its own, named after the folder it runs in. The setup cannot check for a subdomain before it deploys (no wrangler command reads it without the risk of registering one), so register yours in the dashboard first. Without a terminal the setup runs only with `--yes`, and it prints the account and the Worker name before it deploys.

macOS and Linux are the tested systems. Windows is untested.

## Install

```
git clone <this repository> wacli-claudeflare
cd wacli-claudeflare
npm ci
npx wrangler login
npm run setup
```

`npm run setup` checks your login, asks for a Worker name (it refuses one already in use on your account), makes two secrets, deploys, waits for the Worker to answer and checks it with both keys. It ends by printing your address. After a failure it prints what to do next, usually to run it again: the next run sends the same secrets again and checks again, whether or not Cloudflare took the failed deploy, and a new pair replaces `.install/secrets.env` only once a check with it has passed.

Options go after `--`, for example `npm run setup -- --name my-whatsapp --interval 30`:

| Option | Meaning |
|---|---|
| `--name` | The Worker's name. It becomes part of the address. |
| `--mode` | `read-only` (default) or `read-send`. |
| `--interval` | Minutes between syncs, 1 to 1440 (default 15). |
| `--budget` | Rows a day the sync may write, 2001 to 100000 (default 70000; Cloudflare allows 100,000 for the whole account). |
| `--update` | Deploy the current code to a Worker that exists, keeping its secrets. For a Worker this checkout did not install, it says what it will replace and asks first. |
| `--rotate` | Make two new secrets and set them. Allowed only for a Worker this checkout installed, or with `--update`. |
| `--url` | The Worker's `https` address, when wrangler's output does not show it. The keys are sent there only after you confirm its host. |
| `--yes` | Confirm without asking. Required when there is no terminal. |
| `--dry-run` | Print what it would do and reach nothing. |

Your choices are saved in `.install/` (ignored by git). They are not in `wrangler.jsonc`, so a later `git pull` never conflicts. Every deploy prints the three settings it sends, and a run that would change one asks first. One checkout holds one install: for a second Worker, use a second clone.

## Pair your phone

Open `https://<name>.<your-subdomain>.workers.dev/ui`. The setup printed it. Sign in with the page password, which is `API_TOKEN` in `.install/secrets.env`. Choose a QR code or a pairing code, and in WhatsApp on your phone open Settings, Linked devices, Link a device. The first sync starts within one sync interval (15 minutes by default), or sooner if an agent asks for one.

## Connect an agent

Give the agent one address: `https://<name>.<your-subdomain>.workers.dev/llms.txt`. It tells the agent how to download the `wa` command-line client from your Worker and what to ask you for.

The agent needs its key. The key is the one line of `.install/agent-token`. Give it to the agent through its host's secret or environment setting, as `WA_TOKEN`. Never paste it into a chat.

For an MCP client, the endpoint is `https://<name>.<your-subdomain>.workers.dev/v1/accounts/default/mcp`, with the header `Authorization: Bearer <the agent key>`, set in the client's settings and not typed on a command line.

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
npm ci
npm run setup -- --update
```

`--update` deploys the new code and keeps your secrets and your data.

## Remove

1. Open `/ui` and unlink the phone. If that fails, remove the device in WhatsApp on your phone (Settings, Linked devices).
2. `npx wrangler delete --name <name>`. This deletes the Worker. Treat its database as gone with it (every stored chat, message and the WhatsApp session) and do not count on getting it back. Whether Cloudflare erases the stored data at once has not been checked.
3. `rm -rf .install`.

## Secrets

- `.install/secrets.env` holds `API_TOKEN` (the page password) and `AGENT_TOKEN` (the agent's key). `.install/agent-token` holds the agent key alone. The folder is mode 700 and the files 600. Nothing else holds them but Cloudflare.
- The setup never prints a secret and never passes one on a command line.
- To replace both: `npm run setup -- --rotate`. It signs you out of `/ui` and the old agent key stops working. Give the agent the new one.
- Anyone who holds `API_TOKEN` can pair and unlink the account. Anyone who holds `AGENT_TOKEN` can read every stored message.

## Privacy

- **Stored:** your contacts, chats, message text and metadata, and each message in its protobuf form without thumbnails, in the Worker's Durable Object database on your Cloudflare account. Also the WhatsApp session keys. Media files are not stored.
- **Logs:** Workers Logs keep structured lines for seven days. They hold no message text, names, JIDs or phone numbers. Cloudflare's own request log holds the URL path, so the service keeps ids and search words out of URLs.
- **Who can read it:** you, anyone with access to your Cloudflare account, and Cloudflare. An agent with the agent key reads everything it asks for, and the company that runs the agent's model sees what it reads. Messages come from other people and can try to instruct the agent. The agent cannot send, pair or unlink.

## More

- `AGENTS.md` is for developers: the layout, the test gate and what each part taught.
- `PLAN.md` is the roadmap and the Free plan budget.
- `cli/README.md` documents the `wa` command-line client.
- This repository is private and has no licence yet. `PLAN.md` ("Deploy your own") lists what is left before it could be public.
- Licences (not legal advice): the Worker bundle that a deploy builds includes `libsignal` 6.0.0, which is GPL-3.0. A deploy from source builds that bundle in your own Cloudflare account. Whoever hands a built bundle to others takes on the GPL's duties for it.
