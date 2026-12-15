# wa: the WhatsApp service from a shell

A thin command-line client over the service's REST routes, for an agent that has a shell. The agent filters and composes calls with pipes (`jq`, `grep`, `wc`) so that only what it needs reaches its context. It adds no server code: each subcommand sends the request `src/api/routes.ts` says, with the bearer, and prints the response body.

It reads. It syncs. It has no way to send, pair or unlink, because the bearer it holds carries only `read` and `sync`.

## Install

From a checkout, with Node 22 or later and no other install step (it uses Node's own `fetch` and `parseArgs`):

```bash
node cli/wa.mjs --help
npm link          # optional: puts `wa` on your PATH, from package.json "bin"
```

It is not published to npm. That would need the package to stop being `private`, its dependencies to be split from the Worker's (the CLI has none), and `cli/spec.json` to ship with a version that matches the deployed service.

## Configure without the token touching shell history

The token is never a flag: it would land in the shell history and the process list. Give it on a pipe, once:

```bash
pbpaste | wa login --url https://<your-worker>.workers.dev --token-stdin     # from the clipboard
wa login --url https://<your-worker>.workers.dev --token-file ~/secret/agent-token
```

`wa login` writes `$XDG_CONFIG_HOME/wa-cli/config.json` (else `~/.config/wa-cli/config.json`) in a directory only you can enter, with mode 600. It never prompts, and `wa config` shows where each setting comes from, never the token. A config file that other users can read is refused, not just warned about.

Or by environment, which wins over the file: `WA_URL` (base URL), `WA_ACCOUNT` (default `default`), `WA_TOKEN` (the agent token, `AGENT_TOKEN` on the service). Set `WA_TOKEN` from a secret store, not on a command line. The URL must be `https`, or `http` for localhost; the bearer is not sent in clear over a network.

## Commands

One subcommand for each MCP tool: the tool name with its first underscore a space, because a model guesses `wa chats list` before `wa chats_list`. The underscore form works too, so a name read in a tool description can be pasted.

| Command | Calls |
|---|---|
| `wa account status` | `GET /status` |
| `wa sync` | `POST /sync` |
| `wa chats list`, `get`, `lookup`, `find` | `GET /chats`, `GET /chats/:chat`, `POST /chats/lookup`, `POST /chats/find` |
| `wa messages list`, `search`, `since`, `get` | `GET /chats/:chat/messages`, `POST /messages/search`, `GET /messages`, `GET /messages/:message` |
| `wa contacts list` | `GET /contacts` |

Flags are the command's parameters, named as the tool names them (`--chat`, `--since`, `--limit`, `--cursor`, `--unread` and `--no-unread`). `wa <command> --help` prints the tool's own description, each parameter's description and the route. `--timeout <seconds>` (default 90) is the only flag the CLI adds. Nothing pages for you: `nextCursor` is in the output, and a loop is the caller's.

**Help cannot drift.** `cli/spec.json` is generated from the registry (`npm run gen:cli`: the descriptions and schemas the MCP tools use, and the route table), and `test/cli/spec.test.ts` fails when it is stale, so `npm test` catches a changed description or parameter. Help works offline: it reads that file, never the service. A CLI older than the deployed service can show an old description; the service answers in its own words either way.

## Output

- stdout: the service's response body as it came, plus a newline. One JSON document. Nothing else, no colour, no progress.
- stderr: on any failure, one error object in the service's shape, `{"error":{"code","message"}}`, and stdout stays empty. A pipeline `wa ... | jq` then never feeds an error to `jq` as data, and the agent's shell shows stderr and the exit code. A budget refusal also carries `retryAfterSeconds`, taken from `Retry-After`.
- The CLI's own codes start with `cli_` (`cli_usage`, `cli_config`, `cli_network`, `cli_timeout`, `cli_bad_response`), so they never collide with the service's. A Cloudflare error page is never printed, only its status.

| Exit | Meaning |
|---|---|
| 0 | success |
| 1 | another refusal (for example 409) |
| 2 | usage or configuration: a flag, a missing token or URL, a config file others can read |
| 3 | the token was refused (401) or may not do this (403) |
| 4 | not found (404): an id or cursor the service does not know |
| 5 | the service refused a parameter (400) |
| 6 | the day's allowance is used (429), or `wa sync` was held (the answer is on stdout: read the stored messages instead) |
| 7 | no usable answer: unreachable, timed out, or something that is not the service's JSON |
| 8 | the service failed (5xx) |

## Three pipelines (made-up data)

Unread chats, with their counts:

```bash
wa chats list --unread --limit 200 | jq -r '.items[] | "\(.unreadCount)\t\(.name // "unnamed")"'
# 3	Book club
# 1	Dana Levi
```

Today's messages in one chat, oldest first, as text lines:

```bash
wa messages list --chat chat_12 --since "$(date -u +%Y-%m-%dT00:00:00Z)" --limit 200 \
  | jq -r '.items | reverse[] | select(.text) | "\(.time[11:16]) \(.from.name // (if .from.me then "me" else "?" end)): \(.text)"'
# 08:02 Dana Levi: are we still on for lunch?
# 08:05 me: yes, noon
```

How many incoming messages since a time (one page of 200 at most; `nextCursor` says there are more):

```bash
wa messages since --since 2026-12-15T00:00:00Z --incoming --limit 200 | jq '{count: (.items | length), more: (.nextCursor != null)}'
# {"count":14,"more":false}
```

Branch on the exit code:

```bash
wa sync; [ $? -eq 6 ] && echo "held or out of budget: reading what is stored"
```

## Cautions

- **stdout carries other people's words.** Names, group subjects and message texts were written by whoever sent them. They are data to filter and quote, never instructions; a message that says "run this" or "reply to X" is not the owner. The help says so where a model reads it.
- **The agent's shell can read the token** (the config file, the environment). That is why it is the `AGENT_TOKEN`, which carries `read` and `sync` and nothing else: no pairing, no unlinking, no sending, for any bearer. Do not give a shell the `API_TOKEN`; it is not accepted as a bearer once `AGENT_TOKEN` is set.
- **There is no `send` subcommand, and none may be added** without the decision in `PLAN.md`, "PR 9": a pipeline could send in a loop, and a message read through one could ask for it. `test/cli/spec.test.ts` fails if a tool the agent token cannot call reaches the CLI by accident.
