# Plan: port wacli to JavaScript on Cloudflare Workers

Status: plan only. Nothing here is implemented except the throwaway spikes in `spikes/workerd-baileys/`.
Written 2026-12-13 against `openclaw/wacli` at commit `78c5713a` and Cloudflare docs fetched the same day.

## What this plan delivers

A WhatsApp client that runs entirely on Cloudflare and keeps wacli's behavior: pair a device, sync it on a schedule and on demand, store messages in SQLite with full-text search, send messages, and fetch media.

**Changed on 2026-12-13: scheduled sync replaces the always-open socket.** The first version of this plan held one WhatsApp socket open all day per account, like `wacli sync --follow`. Outbound WebSockets do not hibernate (**documented**, `research/cloudflare-limits.md` line 12). **Inferred:** an open socket therefore keeps the object billed for duration. The lifecycle documentation says an open outbound socket keeps the object in memory for at most 15 minutes per operation (**documented**, `research/cloudflare-limits.md` line 13), so whether it is billed for every second of the day is **unverified**. If it is, that is 10,800 GB-s a day per account at 128 MB, against 13,000 GB-s a day on the Free plan (see [Cost of the sync](#cost-of-the-sync)).

### What the owner said

These four messages are the only settled part of the change. They are quoted exactly.

- "can we remove the always connected and just sync whatsapp every x minutes and then just read from the sql object?"
- "we can have a sync command that trigger it on demand when we want fresh messages"
- "yes, the plan is to have it in addition to the scheduled task that syncs"
- "make sure you add logs so it will be easy to monitor production for errors and for timings"

### The design that follows from them

Each point below is a **proposal**. It names the decision that settles it and the default an agent builds if no answer comes.

- A Durable Object alarm runs the scheduled sync. It connects, drains what WhatsApp queued while the device was offline, writes it to SQL, and disconnects (decision 12).
- The interval is one deploy variable, `SYNC_INTERVAL_MINUTES`, default 15. A per-account interval is a later option (decision 11).
- The `sync` command runs the same sync on demand. A `sync` call during a running sync joins it (decision 8).
- Commands whose effect is `read` or `local` touch only SQL and never connect. Commands whose effect is `fetch`, `outbound`, or `session` connect on demand (decision 13). The effects come from PR 2c (service mode).
- Every command, sync, connection attempt, and alarm run writes one structured log line (decision 10).

The price is latency and live presence. A message reaches the store at the next sync, not when it arrives. Typing and contact presence exist only while a connection is open. Every section below was updated for this.

### The port and how its claims are labelled

The port is not a translation of Go to JavaScript. wacli is 42,000 lines of Go on top of `whatsmeow`, which implements the WhatsApp Web protocol. No JavaScript build of `whatsmeow` exists. The port swaps `whatsmeow` for Baileys (`baileys@7.0.0-rc14`), rebuilds wacli's store and command logic on top of Baileys, and replaces the CLI process model with one Durable Object per WhatsApp account.

Seven labels mark the claims below:

- **Measured** means someone ran it. Spike timings ran in local `workerd` on 2026-12-13 as single runs on one Mac, so treat them as order of magnitude. Live results name their date.
- **Documented** means Cloudflare's or WhatsApp's own pages say so. Cloudflare sources are in `research/cloudflare-limits.md`. Other pages are linked where they are cited.
- **Read from source** means the installed code says so, read but not run. Baileys claims refer to `baileys@7.0.0-rc14` under `node_modules/baileys/lib`. Line numbers are approximate.
- **Inferred** means reasoned from labelled facts, not stated by any source and not run. Where a PR below checks an inferred item, the item points to it.
- **Unverified** means an open question that no source answers. The text says what would settle it.
- **Guessed** means a number picked without evidence, to be replaced by a measurement.
- **Proposal** means a design choice the owner has not made. Each names its item under [Decisions for you](#decisions-for-you) and the default to build.

## What the spikes settled

| Question | Experiment | Result | Decision |
|---|---|---|---|
| Does Baileys run in `workerd`? | Bundle and run `makeWASocket` in a Durable Object, unmodified. | **Measured:** bundles, then throws `ws does not work in the browser`. | Replace `ws` with a shim. |
| Can a Durable Object complete WhatsApp's handshake? | Same, with a 50-line `ws` shim over `fetch` with `Upgrade: websocket` and an `Origin` header. | **Measured:** Noise handshake completes and WhatsApp sends a `pair-device` QR ref 470 to 690 ms after connect, in 3 of 3 runs. | The port is feasible. Use Baileys. |
| Does the Rust WASM that Baileys 7 depends on load? | Run with the stock loader (base64, compiled at runtime), and with the `.wasm` extracted to a static import. | **Measured:** both work locally. Production behavior for runtime compilation is not documented. | Ship the static import. It works either way and cuts 1.2 MB. |
| Is Baileys' built-in WhatsApp version current? | Connect with defaults. | **Measured:** WhatsApp answers `<failure reason='405'>`. With `fetchLatestWaWebVersion()` the handshake passes. | Fetch the version at connect. Cache the last good one. |
| Does wacli's schema run on Durable Object SQLite? | Execute wacli's `schema.sql`, FTS5 table, and triggers unchanged. | **Measured:** all statements pass. Foreign keys are on. Cascade delete and the FTS update trigger behave as in native SQLite. `PRAGMA journal_mode=WAL` is refused, which wacli already tolerates. | Port the schema verbatim into the Durable Object. |
| Does wacli's search query return the same rows? | wacli's FTS query on 100,000 messages, on Durable Object SQLite and on Node's SQLite as a control. | **Measured:** identical first row, snippet, and `bm25` score. | Port the query, with the fix in the next row. |
| Is search fast enough? | Same run, timed. | **Measured:** 0.6 to 1.8 s on Durable Object SQLite and 0.3 to 1.1 s on the control when a chat filter is present. `EXPLAIN QUERY PLAN` shows both engines walk `idx_messages_chat_ts` first. With `+m.chat_jid` the query takes 2 to 8 ms on both. | The slowness is wacli's query plan, not the platform. Force FTS-first in the port. |
| Does media decryption need custom crypto? | Streaming `aes-256-cbc` plus incremental HMAC through `node:crypto` in `workerd`. | **Measured:** 100 MiB decrypts in 85 ms. | Use `node:crypto` streams. No extra library. |
| Does the bundle fit? | `wrangler deploy --dry-run`. | **Measured:** 6.3 MiB (1.0 MiB gzip). **Documented** limit: 64 MiB. Startup profile spans 114 ms against a 1 s limit. | No bundle work needed. |

Not settled by any local run, and gated in the PRs below:

- Whether WhatsApp accepts the connection from Cloudflare's shared IPs with the `CF-Worker` header that `fetch` adds (PR 1).
- How long a sync takes after a quiet gap and after a busy one, and whether WhatsApp delivers everything it queued for a device that is offline most of the time (PR 3).
- Whether a first history sync fits in 128 MB (PR 5).
- Whether the Go binary compiled to WASM is a contender. Go is not installed on this machine, so I did not measure it.

To rerun the spikes, see [Rerun the spikes](#rerun-the-spikes).

## Facts about wacli that shape the port

The full inventories are in `research/cmd-inventory.md` and `research/wa-layer-inventory.md`.

- wacli has 116 runnable commands. It uses about 70 `whatsmeow` client methods and handles about 50 event types.
- State lives in two SQLite files: `wacli.db` (messages, chats, contacts, groups, FTS5) and `session.db` (the `whatsmeow` device, Signal sessions, and app-state keys).
- `sync --follow` is the only long-lived process. It holds a file lock and serves other commands over a Unix socket. Only 30 of the live commands can delegate to it. The rest fail with "store locked" while sync runs. The port does not keep this process. It keeps the shape of `sync --once`, which connects, exits after `--idle-exit` (30 s) with no message, receipt, or app-state event, and records a successful-sync time (`research/wa-layer-inventory.md` section 3.3).
- The send path protects the account. wacli records a send intent before dispatch, retries once and only for errors raised before transmission, and reports "may still have gone through" for ambiguous outcomes. It warms up the recipient with `IsOnWhatsApp` and `GetUserInfo` first.
- Reconnect backoff doubles from 2 s to 30 s. On-demand history requests ask for 50 messages each, up to 100 requests.
- Webhooks are best effort: a queue of 512, no retries, and an optional `X-Wacli-Signature` HMAC header.

## Options compared

| | JavaScript port in a Durable Object | Go binary in Cloudflare Containers |
|---|---|---|
| Protocol library | Baileys 7 release candidate. One maintainer group. Broke on a stale version number during the spike. | `whatsmeow`. More widely deployed. |
| Code to write | Most of wacli's 42,000 lines, rewritten. | A small HTTP adapter. |
| Session key durability | Each write is a synchronous SQLite transaction in the Durable Object. | **Documented:** container disk is wiped on sleep. Snapshots leave a window where Signal keys roll back. |
| Cost | Scheduled sync: duration only while a sync or a command that connects runs. A real sync's duration is unmeasured. With the one measured connection (about 3.8 GB-s), a 15-minute interval is about 365 GB-s a day per account, against 13,000 a day on the Free plan (**documented** allowance, inferred arithmetic; see [Cost of the sync](#cost-of-the-sync)). An always-open socket would be 10,800 GB-s a day. | About $1.70 to $6.90 a month on top of the $5 plan, by the research agent's arithmetic, for a container running all day. **Documented:** Containers are not available on the Free plan. |
| Live commands | All of them. One object owns the database and opens the socket on demand. | Only the 30 that delegate, while `sync --follow` runs. |
| Platform fit | Native: SQLite, alarms, R2, Queues. | Runs beside the platform. Container stops when its Durable Object goes inactive, with a 6-hour cap on the inactivity timeout. |

My recommendation is the JavaScript port, with a narrower first scope than "all 116 commands". The handshake spike removes the main reason to avoid the port, and the Durable Object solves the session durability problem that the Container option leaves open. The cost is real: you rebuild behavior that wacli's 55,000 lines of tests currently guard, on a release-candidate library. PR 1 and PR 3 are cheap exits. If either fails, stop and take the Container path.

## Target architecture

	client (CLI, MCP, or curl)
	        |  HTTPS, Cloudflare Access service token
	        v
	Worker "gateway"  ── routes /v1/accounts/:account/* ──┐
	                                                       v
	                              Durable Object "Account" (one per WhatsApp account)
	                              ├─ SQLite: auth state, wacli schema, FTS5, send intents, sync state
	                              ├─ alarm: scheduled sync every SYNC_INTERVAL_MINUTES (proposal, decision 11)
	                              ├─ Baileys socket, open only during a sync or a fetch, outbound, or session command
	                              │     └─ outbound WebSocket ──> web.whatsapp.com
	                              └─ read and local commands answer from SQLite and never connect
	                                     |                         |
	                                     v                         v
	                              R2 bucket: media          Queue: webhook delivery, media jobs

Changed on 2026-12-13: the alarm used to be a 5-minute heartbeat for an always-open socket, and the object also served a hibernatable WebSocket event stream to clients. The reason for the change is in [What this plan delivers](#what-this-plan-delivers). The event stream is now a proposal (decision 9).

### One Durable Object per account

The object is the single writer for one WhatsApp account. It replaces three wacli mechanisms at once: the file lock, the Unix socket, and the mutex-based write sequencer. JavaScript in a Durable Object runs one event at a time and SQLite calls are synchronous, so ordering comes from the runtime.

Use Durable Object SQLite, not D1. The socket and the database must commit together. Both cap at 10 GB. Durable Object storage costs $0.20 per GB-month against $0.75 for D1, rows can be 8 MB against 2 MB, and D1 cannot re-import an FTS5 export (all **documented**; the two storage prices were checked again on the [D1 pricing page](https://developers.cloudflare.com/d1/platform/pricing/), modified 2026-10-30, and the Durable Objects pricing page, both fetched 2026-12-13).

### Sync lifecycle

Changed on 2026-12-13. This section used to describe an always-open socket kept alive by a 5-minute alarm. PR 3 holds the details of what replaces it.

1. **Proposal** (decision 12): one idempotent `ensureScheduled()` makes the alarm match the stored state. A paired account has an alarm at `next_sync_at`. Any other account has none, so an unpaired, pairing, or revoked account never connects on its own. PR 3 says when it runs.
2. The alarm runs one sync. The sync's outcome sets the next alarm time (PR 3's transition table). The interval is the deploy variable `SYNC_INTERVAL_MINUTES` (**proposal**, decision 11).
3. A sync connects, waits until WhatsApp has delivered what it queued while the device was offline, writes it to SQLite, and disconnects. Baileys tells the object when the server has sent the queue: `connection.update` with `receivedPendingNotifications: true` (**read from source**, details in PR 3).
4. The `sync` command runs the same sync on demand. **Proposal** (decision 8): a `sync` call during a running sync joins it instead of starting another.
5. Commands with effect `read` or `local` answer from SQLite and never connect. Commands with effect `fetch`, `outbound`, or `session` connect on demand. **Proposal** (decision 13): such a command reuses the connection of a running sync, and its own connection lingers after the command, then closes.
6. Deploys, runtime updates, and placement moves end a running sync with no shutdown hook (**documented**). The next sync converges. WhatsApp delivers messages queued while offline (**inferred**, checked in PR 3).

**Documented:** an alarm handler has a 15-minute wall-time limit, and a thrown alarm is retried up to 6 times with backoff from 2 s ([alarms](https://developers.cloudflare.com/durable-objects/api/alarms/), [limits](https://developers.cloudflare.com/durable-objects/platform/limits/), fetched 2026-12-13). A sync must finish well inside 15 minutes, and the handler must catch its own errors so the platform's retries do not multiply connections.

CPU per event defaults to 30 s, and each incoming request or WebSocket message resets the budget (**documented**, `research/cloudflare-limits.md` section 2). **Inferred:** a sync spreads its work over many incoming frames, so it should not need more. Leave `limits.cpu_ms` unset in PR 3. PR 5 measures CPU per event during a first history sync and sets `limits.cpu_ms` in `wrangler.jsonc` only if that needs more than 30 s. Whether the Free plan allows that setting is **unverified**: the limits page lists no plan difference for Durable Object CPU.

### Cost of the sync

All figures are per account, at the 128 MB that Durable Object duration is billed at. Allowances are **documented** on the [Durable Objects pricing page](https://developers.cloudflare.com/durable-objects/platform/pricing/) (modified 2026-12-11) and the [Workers pricing page](https://developers.cloudflare.com/workers/platform/pricing/) (modified 2026-12-08), both fetched 2026-12-13. The arithmetic is **inferred**.

| Allowance | Free plan | Paid plan ($5 a month minimum) |
|---|---|---|
| Durable Object duration | 13,000 GB-s a day | 400,000 GB-s a month, then $12.50 per million GB-s |
| Durable Object requests (alarm invocations count) | 100,000 a day | 1 million a month, then $0.15 per million |
| SQLite rows read | 5 million a day | 25 billion a month, then $0.001 per million |
| SQLite rows written (each `setAlarm()` is one) | 100,000 a day | 50 million a month, then $1.00 per million |
| SQLite stored data | 5 GB in total | 5 GB-month, then $0.20 per GB-month |
| Storage per object | 1 GB in the limits FAQ, 10 GB in its table: the page contradicts itself | 10 GB |
| CPU per Durable Object event | 30 s default on the limits table, but its FAQ implies the Workers limit, 10 ms on Free: **unverified** (see [Free tier budget](#free-tier-budget)). Raising it with `limits.cpu_ms` is Paid only. | 30 s default, up to 5 min |
| CPU per Worker invocation (the gateway) | 10 ms | 30 s default |

**Documented:** the Free plan can create only SQLite-backed Durable Objects, so the storage backend is available. Whether alarms work on the Free plan: not stated on the alarms or limits pages. The pricing page counts alarm invocations as requests, which suggests they do (**inferred**, unverified).

Duration per day. The only measured number is about 3.8 GB-s for an `auth.status` probe that connects and stays up for the 30-second settle (PR 2). **A real sync's duration is unmeasured.** The table assumes each sync costs the same 3.8 GB-s. **Documented:** an object that is idle and eligible for hibernation is not billed for duration, and a pending `setTimeout` or `setInterval` keeps an object in memory (`research/cloudflare-limits.md` section 1). Between syncs the object has no socket. Timers are the risk. Baileys' event buffer sets a 30-second timer when it starts buffering (`Utils/event-buffer.js` about 34-53), and `upsertMessage` schedules 100 ms flush timers (`event-buffer.js` about 141-167). `end()` calls `ev.destroy()`, which clears the 30-second timer and the one tracked 100 ms timer, but not the untracked 100 ms timer at about line 148 (**read from source**). **Inferred:** the idle time between syncs is free only if no timer, from Baileys or from this code, outlives `end()`. PR 3 measures it.

| | Syncs a day | GB-s a day | Accounts inside the Free 13,000 a day | GB-s a month (30 days) | Accounts inside the Paid 400,000 a month |
|---|---|---|---|---|---|
| Always-open socket | n/a | 10,800 | 1 | 324,000 | 1 |
| Sync every 5 minutes | 288 | 1,094 | 11 | 32,832 | 12 |
| Sync every 15 minutes | 96 | 365 | 35 | 10,944 | 36 |
| Sync every 60 minutes | 24 | 91 | 142 | 2,736 | 146 |

The side conversation quoted, from memory, "about 11,000 GB-s a day" for an always-open socket. The documented 128 MB rule gives 0.125 GB × 86,400 s = 10,800 GB-s, so the figure holds. The quoted "about 13,000 GB-s a day" on the Free plan matches the pricing page exactly.

Other allowances a scheduled sync can hit:

- **Requests.** One per alarm: 288 a day at 5 minutes, far under 100,000. Whether frames received on an outbound WebSocket count as requests is not documented.
- **Rows written.** One per `setAlarm()`, plus the sync-state row, plus every stored message. A message writes several rows (the message, the FTS index, trigger side effects). The count per message is unmeasured. At 100,000 rows a day on the Free plan, a busy account or a first history sync is the likely limit, not duration.
- **Storage.** 5 GB in total on the Free plan, shared by every account.
- **Gateway CPU.** The Free plan gives the gateway Worker 10 ms of CPU per request. The pairing pages render a QR code in the gateway. Whether that fits in 10 ms is unmeasured.

### Free tier budget

Added on 2026-12-13. The owner's rule: "make sure we are able to run everything on the free tier. if we can't let me know why" (decision 7). Every figure below was read on 2026-12-13 from the linked page, with the page's modified date. Every limit is per Cloudflare account, so all WhatsApp accounts on the deploy share it. Daily allowances reset at 00:00 UTC.

**What happens at a limit** (**documented**). Durable Objects: "If you exceed any one of the free tier limits, further operations on your Durable Objects may fail with an error." Workers requests: Error 1027 until midnight UTC. Gateway CPU: Error 1102 for that request. Logs: ingestion stops until 00:00 UTC. **Inferred:** a sync that hits the rows-written limit fails its writes, auth key writes included, so the service must stop itself before the limit, not at it.

| Limit (Free) | Figure | Source | What uses it | Expected use, one account | Headroom |
|---|---|---|---|---|---|
| Worker requests | 100,000 a day | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), modified 2026-11-25 | every gateway call and page load | API calls plus at most 60 page loads per 3-minute pairing (3 s refresh) | large; unmeasured traffic |
| Worker CPU per HTTP request | 10 ms; over it fails with Error 1102. `limits.cpu_ms` can be raised on Paid only | same | gateway: routing, cookie HMAC, page rendering, QR SVG | QR page: about 1 ms warm, 7 to 9 ms on a cold isolate (**measured**, Node proxy, below) | thin on a cold isolate |
| Worker size | 64 MiB uncompressed; no compressed limit | same | the bundle | 6.25 MiB (**measured**) | 57.7 MiB, 90% |
| Worker startup | 1 s | same | global scope | 36 ms at deploy (PR 1) | large |
| Subrequests | 50 per request; 1,000 to Cloudflare services | same | WhatsApp socket, version fetch, CDN media fetch | a few per sync (**inferred**) | large |
| Environment variables | 64 per Worker, 5 KB each | same | `API_TOKEN`, `SERVICE_MODE`, `SYNC_INTERVAL_MINUTES` | 3 | 61 |
| Workers per account | 100; version retention 30 days | same | one Worker | 1 | large |
| Durable Object classes | 100 (Free); SQLite backend only, key-value not available | [DO limits](https://developers.cloudflare.com/durable-objects/platform/limits/), modified 2026-11-13; [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), modified 2026-12-11 | `Account` is SQLite-backed (`wrangler.jsonc`) | 1 class | fits |
| DO requests | 100,000 a day; alarms, RPC sessions and WebSocket messages count; incoming WebSocket messages billed 20:1, outgoing free | DO pricing | alarms, gateway RPC, frames from WhatsApp | about 96 alarms plus gateway calls plus frames / 20 (**inferred**, under 1,000) | about 100 accounts |
| DO duration | 13,000 GB-s a day, billed at 128 MB | DO pricing | open WhatsApp socket during a sync or a connecting command | 365 GB-s at a 15-minute interval, **if** a sync costs the 3.8 GB-s of the one measured probe | 35 accounts |
| DO CPU per event | 30 s default per incoming request or WebSocket message on the limits table, with no plan column. The same page's FAQ says Durable Objects "have the same per invocation CPU limits as any Workers do", which on Free is 10 ms. **Unverified which applies.** | DO limits | Baileys: Noise, Signal decryption, protobuf, history chunks; store writes | unmeasured | unknown |
| SQLite rows written | 100,000 a day; each `setAlarm()` is one; deletes count | DO pricing | messages, chats, contacts, receipts, Signal keys, `sync_state`, alarms | see "Rows written per message" below | **the binding limit** |
| SQLite rows read | 5,000,000 a day | DO pricing | queries, search | a chat-filtered FTS-first search read 900 rows in the PR 4a lesson | large if every query is bounded |
| SQLite storage | 5 GB in total; per object the limits table says 10 GB and the FAQ says "1 GB on the Free plan"; at the cap writes fail with `SQLITE_FULL` | DO limits | the whole account database | 647 bytes per message with wacli's schema (**measured**) | about 1.5 million messages per object at 1 GB |
| Alarm wall time | 15 minutes per alarm invocation; at-least-once; 6 retries | DO limits, [alarms](https://developers.cloudflare.com/durable-objects/api/alarms/), modified 2026-11-18 | the scheduled sync | under 60 s by the done rule | large |
| Alarms on Free | not stated on the alarms, limits or pricing pages | | the scheduled sync | | **unverified** |
| Workers Logs | 0.5 GB ingested a day, 7 days retention, ingestion stops at the limit until 00:00 UTC; 256 KB per log | [Observability pricing](https://developers.cloudflare.com/observability/pricing/), modified 2026-11-11, effective 2026-12-01; [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/), modified 2026-12-11 | invocation logs and `src/log.ts` lines | about 400 events a day at about 1 KB (**guessed** size) | large |
| `wrangler tail` | 10 viewers per Worker; whether it counts toward ingestion is not stated | [Real-time logs](https://developers.cloudflare.com/workers/observability/logs/real-time-logs/), modified 2026-11-30 | debugging | | **unverified**, inferred not counted |
| Workers Builds | 3,000 build minutes a month, 1 concurrent build, 20-minute timeout; behaviour at the limit not stated | [Builds limits](https://developers.cloudflare.com/workers/ci-cd/builds/limits-and-pricing/), modified 2026-10-28 | deploy of `main` and a Preview per pull request | unmeasured, **guessed** 1 to 2 minutes a build | about 1,500 builds a month |
| Queues | available on Free since 2026-02-04: 10,000 operations a day, about 3 per delivered message, retention 24 hours, not configurable | [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/), [Queues limits](https://developers.cloudflare.com/queues/platform/limits/), both modified 2026-10-30 | webhooks, if used | one event per stored message | about 3,300 deliveries a day |
| R2 | 10 GB-month, 1 million Class A, 10 million Class B a month, egress free; using it needs "an R2 subscription" added through a "checkout flow" | [R2 pricing](https://developers.cloudflare.com/r2/pricing/), modified 2026-12-08; [R2 get started](https://developers.cloudflare.com/r2/get-started/), modified 2026-11-12 | stored media | | **not used**: whether the checkout needs a payment method is unverified, so the rule below excludes it |
| Cloudflare Access (Zero Trust Free) | Free plan supports service tokens, but onboarding requires "entering your payment details. If you chose the Zero Trust Free plan, this step is still needed but you will not be charged." | [Zero Trust setup](https://developers.cloudflare.com/cloudflare-one/setup/), modified 2026-10-12 | API protection | | **cannot**: needs a payment method |
| Cron Triggers | 5 per account; CPU 10 ms per run on Free | Workers limits | not used; fallback for alarms only | 0 | 5 |
| D1, KV | not used | | | | |
| GitHub Actions, private repository, GitHub Free | $12 of included compute a month; a standard Linux runner costs $0.006 a minute, so 2,000 minutes | [GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions) | `.github/workflows/ci.yml`, on every push and pull request | runs took 66 to 113 s (last 15 runs), so about 2 billed minutes each (**inferred**) | about 1,000 runs a month |

**Rows written per message** (**measured** on 2026-12-13 with `cursor.rowsWritten` in the Workers test pool, local `workerd`, by `spikes/free-tier/rows-written.test.ts`). wacli's ported schema, from `src/store/`:

| Write | Rows |
|---|---|
| plain text message, new | 19 |
| plain text message from me | 22 |
| message with a quoted reply and 2 mentions | 23 |
| reaction | 18 |
| edit | 18 |
| the same message upserted again | 6 |
| 100 plain messages in one transaction | 1,800 (18 each) |
| chat upsert, new / existing | 3 / 2 |
| contact upsert, new / changed / unchanged | 3 / 2 / 2 |
| receipt row insert / update (raw SQL, the method is not ported) | 4 / 2 |

A lean schema (one `messages` row with a primary key, one external-content FTS5 entry, one chat `last_ts` update) wrote 4 rows per message, and 301 for 100 messages in one transaction. FTS5 works in Durable Object SQLite (**measured**; **documented** on the SQLite storage API page). The cursor counts an FTS5 insert as 1 row, but the FTS5 shadow tables gained 2 rows for one plain insert (`content`, `docsize`), plus segment writes at commit. **Unverified:** whether billing counts those, so a lean message costs 4 to about 7 billed rows. Not counted in either: the Signal session write for each decrypted message (**inferred** at least 1 row), and 812 pre-keys written at pairing (`INITIAL_PREKEY_COUNT`, Baileys `Defaults/index.js`).

| Daily rows written, 100,000 | wacli schema, about 22 a message | lean schema, 5 to 8 a message |
|---|---|---|
| Messages a day, all accounts together | about 4,500 | about 12,000 to 20,000 |
| First history sync of 10,000 messages | about 220,000 rows: 2.2 days of allowance | 50,000 to 80,000: most of one day |
| First history sync of 100,000 messages | about 2.2 million: 22 days | 500,000 to 800,000: 5 to 8 days |
| Fixed cost per account a day at 15 minutes | about 300 (96 `setAlarm()` plus `sync_state`, **inferred**) | same |

**Gateway CPU** (**measured** in Node 22 on this Mac, a proxy for `workerd`, because a Worker's clock does not advance during CPU work). `qrSvg` on a 219-character QR text: 6.8 to 8.9 ms on its first call, 1.1 ms warm. The full account page with a QR: 2.4 to 3.1 ms on its first call after that, 1.0 ms warm. Cookie HMAC sign or verify: 0.02 ms. **Inferred:** a request that lands on a fresh isolate and draws the first QR spends 7 to 12 ms of the 10 ms. A failure costs one refresh, since the page reloads every 3 s. Cloudflare reports `$workers.cpuTimeMs` per invocation in Workers Logs, which settles it.

**Verdict per feature.**

| Feature | Verdict | The number that breaks it, or the reason |
|---|---|---|
| Pairing and its page | Fits, with a risk | A cold isolate drawing the first QR takes 7 to 9 ms in Node against 10 ms. If the live p99 of `cpuTimeMs` on the QR page passes 8 ms, have the `Account` render the SVG once per QR text and hand the page the finished string, so a refresh does no drawing. Pairing writes about 1,000 rows (pre-keys and credentials). |
| Scheduled and on-demand sync | Fits, with two risks | Duration: at 96 syncs a day, 13,000 GB-s allows an average sync of 135 GB-s (1,080 s) for one account, or 135 / N GB-s for N accounts; at the assumed 3.8 GB-s a sync, 35 accounts. Alarms on Free are not documented: if they do not fire, one Cron Trigger (5 allowed) every 15 minutes calls each account's `sync`. Durable Object CPU on Free may be 10 ms per event instead of 30 s (above); if so, a history chunk or a burst of decryptions can fail, and `limits.cpu_ms` cannot be raised on Free. |
| Storing messages, wacli's schema | Fits only a quiet account | About 4,500 messages a day for all accounts together, less with receipts and Signal writes. |
| Storing messages, lean schema | Fits, with a risk | About 12,000 to 20,000 messages a day for all accounts together. Above that, writes fail until 00:00 UTC. Build a daily rows-written budget into `sync_state` (the sync summary already reports `rowsWritten`) and stop syncing at about 80,000, leaving the rest for auth and alarms. |
| First history sync | Cannot in full for a large account | 10,000 messages fit in one day only with the lean schema. 100,000 take 5 to 8 days of the whole allowance. Smallest redesign: store history within the daily budget, newest first, and leave the rest to on-demand backfill. What is lost: older history arrives over days or only when asked for. |
| Search | Fits, with a risk | FTS5 works. 5 million rows read a day allow 50 unbounded scans of a 100,000-message store. Every query must go FTS-first and carry a limit. |
| Read REST API | Fits | One Worker request and one Durable Object request a call, against 100,000 a day each. No rendering. |
| Sending | Fits | Human-paced. Each send connects like a sync and writes a message and an intent. |
| Media stored in R2 | Cannot, under the rule | R2 needs a subscription checkout. That it needs a payment method is **unverified**, so it is excluded until checked. Smallest redesign: fetch from WhatsApp's CDN on demand and stream the decrypted bytes through the `Account` (1 subrequest; the spike decrypted 100 MiB in 85 ms of CPU, which a 10 ms Durable Object limit would not allow in one event). What is lost: media that WhatsApp's CDN has expired needs `media.retry` through the phone, and there is no archive. Small files could live in SQLite rows (8 MB per row) inside the 1 GB per object. |
| Webhooks or events out | Fits, with a risk | Queues is free: 10,000 operations a day is about 3,300 deliveries. Retention is 24 hours, so a receiver down longer loses events. Above 3,300 events a day, deliver with `ctx.waitUntil` and a retry table driven by the sync alarm, which costs rows written instead. |
| API protection with Cloudflare Access | Cannot | Zero Trust onboarding needs payment details even on its Free plan. Keep the bearer token the gateway already checks. What is lost: edge enforcement and per-client service tokens; several tokens can be secrets (64 variables). |
| Logs | Fits | 0.5 GB a day against about 400 KB a day per account (**guessed** line size). At the limit, logging stops until 00:00 UTC; the service keeps running. |
| CI and deploys | Fits | About 1,000 GitHub Actions runs a month on the private repository. Workers Builds: 3,000 minutes and one build at a time, so pull requests queue behind each other. Whether Preview URLs need a paid plan is not stated on the pages read; they are in use today. |
| Several accounts | Fits, with a risk | Rows written decide it, not duration: all accounts share 100,000 rows and 5 GB. With the lean schema, a few ordinary accounts, not 35. Cap the number of accounts in the account registry. |
| Bundle | Fits | 6.25 MiB of 64 MiB. |

### How long a device may stay offline

WhatsApp's help center, fetched 2026-12-13:

- [About linked devices](https://faq.whatsapp.com/378279804439436/?locale=en_US): "We'll also automatically disconnect linked devices after 30 days of inactivity."
- [About linked devices on the WhatsApp Business app](https://faq.whatsapp.com/647349420360876/?locale=en_US): "Linked devices work without your phone online, but will log out if your phone is unused for over 14 days." The same page repeats the 30-day rule.

The 14-day rule is about the phone, not the linked device, and it appears only on the WhatsApp Business app page. The general linked-devices page does not state it, so whether it applies to a regular WhatsApp account is **unverified**. Neither page defines "inactivity". Any sync interval under a day stays far inside both limits, so the logout rules do not bound the interval (**inferred**). How long WhatsApp keeps undelivered messages for an offline device is not documented. That is the real bound, and PR 3 measures it only up to the longest gap it tests.

### Storage

- **Auth state.** Two tables: `auth_creds` (one row) and `signal_keys(type, id, value)`. They implement Baileys' `AuthenticationState`. Every key write commits before the object acknowledges the frame that caused it.
- **Message store.** wacli's `schema.sql` and migrations, unchanged. Keeping the schema lets wacli's own queries serve as the test oracle.
- **Size.** **Measured:** 100,000 synthetic 12-token messages take 57 MB including the FTS index. Real messages differ, so measure again in PR 5.
- **Limits to design for.** **Documented:** 100 bound parameters per statement, 100 KB per statement, and LIKE patterns of at most 50 bytes. Batch `IN (...)` lists, and do not rely on wacli's LIKE fallback search.

### Sending

One serialized send slot inside the object, as in wacli's daemon. A send is an `outbound` command, so it connects on demand. **Proposal** (decision 13): it reuses the connection of a running sync, and disconnects after a short linger (PR 3). Port these rules exactly, with their tests:

- Write the send intent before dispatch. Abort if the write fails.
- Retry once, and only for errors raised before transmission.
- Report an ambiguous outcome as ambiguous. Never resend.
- Warm up the recipient before the first send.
- Keep `--send-spacing` as a per-account setting.

### Media

Stream from WhatsApp's CDN through `node:crypto` into R2 with `FixedLengthStream`, since R2 needs a known length (**documented**). The message row already stores `file_length`. Serve downloads through the gateway, not through public bucket URLs.

A download needs no WhatsApp socket. wacli's `media download --read-only` fetches the CDN URL built from the stored direct path and decrypts with the stored media key, with no session (`research/cmd-inventory.md` row 42, `research/wa-layer-inventory.md` section 4). The port does the same, so downloads and media backfill run outside a sync. Only `media.retry`, which asks the phone to re-upload expired media, needs a connection.

Uploads are the open part. Baileys writes the encrypted file to a temp path with `fs`. The port needs its own encryptor that streams from the request body. Cap upload size in the first version.

### Events out

Changed on 2026-12-13. Events now arrive in batches, one batch per sync. A message received at 10:01 reaches the store, a webhook, and a waiting caller at the next sync.

- **Webhooks.** Send through a Queue with retries and a dead-letter queue. Keep wacli's payload and `X-Wacli-Signature` header so existing receivers work. Queue messages cap at 128 KB (**documented**), which fits wacli's payloads. Each sync enqueues its batch as it writes.
- **`messages.wait`.** wacli's version already polls the database every 250 ms (`research/cmd-inventory.md` row 21). The port polls SQLite the same way and never connects. A wait that blocks inside the object keeps it billed for the wait, so cap its timeout. A caller who wants fresh data calls `sync` first.
- **Event stream.** Proposal, not settled (decision 9). A hibernatable WebSocket stream still costs nothing while idle, but with batched events it adds little over webhooks plus polling `messages.changes`. Default: do not build it in PR 9.

### API shape

One RPC route per wacli command: `POST /v1/accounts/:account/commands/:name`. The body mirrors the command's flags. The response is the command's `--json` output. A registry table maps each name to its handler and parameter schema, so the parity matrix, the API, and any thin CLI share one source.

Protect the Worker with Cloudflare Access. A CLI authenticates with a service token in `CF-Access-Client-Id` and `CF-Access-Client-Secret` (**documented**).

### Build step

Baileys needs two patches, both scripted so a version bump reruns them:

- Alias `ws` to the shim in `wrangler.jsonc`.
- Run `scripts/extract-wasm.mjs` to turn the base64 WASM in `whatsapp-rust-bridge` into a static `.wasm` import.

Pin Baileys to an exact version. A handshake check in CI catches both a broken patch and an upstream protocol change.

### Deploy pipeline

Cloudflare Workers Builds runs on every push. `wrangler.jsonc` sets `build.command`, so both commands below generate the WASM module first.

- A push to `main` runs `npx wrangler deploy` and updates production.
- A push to any other branch runs `npx wrangler preview`. The Preview is named after the branch and served at `<branch>-wacli-claudeflare.<subdomain>.workers.dev`.
- Each Preview gets its own Durable Object namespace and storage, so a Preview cannot reach the production WhatsApp session. The `previews` block in `wrangler.jsonc` declares the binding, because Previews do not inherit top-level bindings.
- Previews do not inherit production secrets. Set a secret for all new Previews with `npx wrangler preview base-config secret put <NAME>`.
- A change that adds a Durable Object migration cannot be rolled back with `wrangler rollback`.

## Parity matrix

Counts come from `research/cmd-inventory.md`. "Baileys API" was checked by name in the Baileys source, not by behavior.

| Family | Commands | Baileys API | Cloudflare primitive | PR |
|---|---|---|---|---|
| `auth`, `auth status`, `auth logout` | 3 | QR events, `requestPairingCode`, `logout` | Durable Object SQLite | 2 |
| `sync` (scheduled and on demand, no `--follow`); `sync health` becomes a report of the stored sync state (proposal, decision 8) | 2 | socket events, `receivedPendingNotifications` | Durable Object, alarm | 3 |
| `messages` read: list, search, starred, show, context, pages, changes, edits, wait | 9 | none, local store | SQLite, FTS5; `wait` polls SQLite | 4, 9 |
| `chats`, `contacts`, `groups`, `calls`, `labels`, `poll` local reads | about 20 | none, local store | SQLite | 4 |
| `send` text, react, location, contact, poll, select; `poll vote` | 7 | `sendMessage` | send slot in the object | 7 |
| `messages` delete, revoke, edit, forward, purge | 5 | `sendMessage`, `chatModify` | send slot | 7 |
| `send` file, sticker, status, voice | 4 | `sendMessage` with media | R2, streaming | 8 |
| `media` download, backfill, retry | 3 | `downloadContentFromMessage`, `updateMediaMessage` (retry only) | R2, Queue; download and backfill need no socket | 8 |
| `chats` archive, pin, mute, read, unread; `contacts save` | 9 | `chatModify`, `readMessages`, `addOrEditContact` | object | 10 |
| `groups` admin, participants, invites, community | about 24 | `group*`, `community*` | object | 10 |
| `channels` | 4 | `newsletter*` | object | 10 |
| `presence`, `profile` | 10 | `presenceSubscribe`, `sendPresenceUpdate`, `updateProfile*`, `fetchStatus`, `getBusinessProfile` | object, on-demand connection; presence answers only while connected | 10 |
| `history` coverage, backfill | 3 | `fetchMessageHistory` | object, a long on-demand connection | 11 |
| `store` cleanup, stats; `chats cleanup`; `groups prune`; `doctor` | 5 | none | SQLite; `doctor` reads the sync state | 11 |
| `accounts` | 5 | none | one object per account, registry in the gateway | 12 |
| `version`, `docs` | 2 | none | gateway | 1 |

## What changes or does not port

- **Existing sessions.** A `whatsmeow` `session.db` cannot become Baileys auth state. You pair again.
- **`sync --follow`.** Changed on 2026-12-13. There is no always-open connection. A scheduled sync and the `sync` command replace it. New data reaches the store at the next sync, so freshness is bounded by the interval. `sync` NDJSON progress output becomes the sync summary (decision 8).
- **`sync health`.** wacli probes the running sync's transport with a ping. With no long-lived transport there is nothing to probe. **Proposal** (decision 8): the port reports the stored `sync_state` row instead: last success, last attempt and outcome, consecutive failures, interrupted runs, next alarm.
- **Presence and typing.** `presence.typing` and `presence.paused` still work as commands that connect on demand, but the indicator lasts only while the connection lingers. `presence.subscribe` answers only while connected, because WhatsApp sends presence only to devices shown as online (`research/wa-layer-inventory.md` section 5.4). Contact presence and `chat_presence` webhook events between syncs are lost.
- **Online status and receipts.** The socket is built with `markOnlineOnConnect: false` (`src/wa/socket-options.ts`). On every open Baileys sends presence `unavailable`, but only when `creds.me.name` is set. Without a name it logs a warning and sends nothing (`Socket/chats.js` about 606-609 and 1065). It never sends `available`. `sendActiveReceipts` starts false and changes only on an `isOnline` update, which only that presence call emits, so it stays false and every message receipt goes out with type `inactive` (`Socket/messages-recv.js` about 39, 1413-1417, 1664). All of this is **read from source**. **Inferred:** the account never appears online to contacts, before or after this change. What changes is timing: Baileys sends the receipt for each message as it processes it, so receipts go out only during a sync. **Inferred:** a sender sees the message as delivered at the next sync, not on arrival. No source documents what WhatsApp shows a sender for an `inactive` receipt. Read receipts go out only from `chats.mark-read`. A `read-only` service mode (PR 2c) still sends these receipts whenever it syncs. That is the open question recorded for PR 5.
- **`messages wait`.** Polls SQLite, so a new message wakes it only after a sync writes it.
- **`contacts import-system`.** The macOS Contacts path runs Swift. Keep only the JSON and NDJSON import.
- **`send voice`.** wacli calls `ffprobe` and `ffmpeg` for duration and waveform. The port accepts a ready Opus file and takes duration as a parameter.
- **Image resize** for group and profile pictures. wacli resizes locally. The port needs a WASM resizer or the Images binding. Decide in PR 10 by trying both.
- **Terminal features.** The QR code, the recipient picker, and y/N prompts become API responses. The QR comes back as a string to render client-side.
- **Link-preview SSRF guard.** wacli checks the resolved IP. Worker `fetch` cannot see it. Use hostname checks. Workers cannot reach your private network, so the exposure is smaller.
- **Baileys gaps found by search.** No handler for `secretEncryptedMessage` (encrypted edits). No call to list subscribed channels. No equivalent of wacli's app-state recovery hooks or keepalive telemetry (the scheduled sync no longer needs the telemetry). Call events are coarser. Each needs a raw query, a Baileys patch, or a documented drop.
- **License.** Baileys is MIT, but it bundles `libsignal`, which is GPL-3.0. Private use is unaffected. Publishing the port is a different question.

## Decisions for you

No experiment settles these. Each has the default I would pick.

1. **Interface.** What replaces the CLI: an HTTP API only, an HTTP API with a thin `wacli`-compatible CLI, or an MCP server for agents. Default: HTTP API first, MCP second, CLI last.
2. **Scope.** All 116 commands, or a core of auth, sync, read, search, send, and media. Default: the core, PRs 1 to 9, then decide.
3. **Accounts.** One account or several. Default: build for several, since one object per account makes it free, and run one.
4. **Ban risk.** This is an unofficial client connecting from shared datacenter IPs. Default: pair a secondary number until PR 3 passes its soak.
5. **Language.** You asked for JavaScript. Default: TypeScript, which compiles to JavaScript and matches Baileys' types. Say so if you want plain JavaScript.
6. **Old data.** Whether to import an existing `wacli.db`. Default: no. Add it later as a SQL-dump upload if you want it.
7. **Free plan only. Decided on 2026-12-13.** The owner's words: "make sure we are able to run everything on the free tier. if we can't let me know why". Everything runs on the Workers Free plan, with no paid product, paid setting, or payment method on the account. The Paid figures in [Cost of the sync](#cost-of-the-sync) stay only as a comparison. [Free tier budget](#free-tier-budget) holds the limits, the measurements, and a verdict per feature, including what cannot run free (stored media in R2, Cloudflare Access) and the redesign for each.
8. **Sync result and staleness.** Proposed in the side conversation, not confirmed:
	- `sync` returns a summary: messages received, rows written, newest message time, duration, and outcome.
	- A second `sync` call during a running sync joins it and gets the same summary, instead of starting another.
	- Every read reports the time of the last successful sync, so a caller can tell how stale the data is.
	- `sync health` reports the stored `sync_state` row instead of probing a transport.
	Default: all four. PR 3 builds the summary, the join, and `sync health`, and stores the time. PR 6 adds it to every read response.
9. **Event stream.** With events in batches per sync, a hibernatable WebSocket stream adds little over webhooks plus polling. Default: drop it from PR 9, keep webhooks and `messages.wait`, and add the stream later if a client needs push.
10. **Log format and its rule.** Proposed, not confirmed: the structured log line in [Logging](#logging), and the review rule that a command, alarm path, or connection path that does not log through the shared helper is sent back. Default: build both as proposed in PR 2d.
11. **Sync interval.** Proposed: a deploy variable `SYNC_INTERVAL_MINUTES` in `wrangler.jsonc`, read through one parser that falls back to 15 on a missing or invalid value, the same pattern as `SERVICE_MODE`. Every account on the deploy shares it. Alternative: a command that stores the interval per account in `sync_state`. Default: the deploy variable at 15, with a per-account override as a later option.
12. **Scheduling and the done rule.** Proposed: the alarm runs the scheduled sync. One idempotent `ensureScheduled()` arms it when the account is paired and clears it otherwise. Each sync's outcome sets the next time, including the backoff after failures. A sync ends 2 s after the last activity once WhatsApp's queue flag has arrived, or at 60 s (PR 3). Default: build it as PR 3 describes, then replace the guessed numbers with PR 3's measurements.
13. **Commands that connect.** Proposed, for commands with effect `fetch`, `outbound`, or `session`:
	- A command reuses the connection of a running sync.
	- A command that opens its own connection drains the offline queue like a sync, and that drain counts as a sync: it writes what arrives and updates `sync_state`.
	- The connection lingers after the last such command, then closes.
	- `auth.status { connect: true }` becomes a sync that reports whether it connected, instead of holding the socket for 30 s.
	Default: all four, as PR 3 describes.

## Pull requests in landing order

	PR 1 scaffold ─┬─> PR 2 session ──> PR 2b pairing UI ──> PR 2c service mode ──> PR 2d logs ──> PR 3 sync ─┐
	               │                                                                                          │
	               └─> PR 4 store ─┬──────────────────────────────────────────────────────────────────────────┴─> PR 5 ingest
	                               └─> PR 6 read API ──> PR 12 clients

	PR 5 ingest ─┬─> PR 7 send ──> PR 10 live admin
	             ├─> PR 8 media
	             ├─> PR 9 events out
	             └─> PR 11 history, upkeep

- PR 2b and PR 2c (service mode) have landed.
- PR 2d is small and lands before PR 3, so the sync logs from its first deploy.
- PR 4 depends only on PR 1 and can run in parallel with PRs 2 to 2d and PR 3.
- PR 6 depends only on PR 4 and can run in parallel with PR 5, on fixtures.
- PRs 7, 8, 9, and 11 are independent of each other after PR 5.
- Review-gated before merge: PR 2 (pairing flow), PR 7 (anything that sends), PR 12 (client interface).
- Free tier only (decision 7). No pull request may add a Cloudflare product, binding, or setting that needs a paid plan or a payment method, such as `limits.cpu_ms`, R2, or Cloudflare Access. A pull request that adds a product cites its free allowance from Cloudflare's current documentation, with the page and its modified date, and adds its row to [Free tier budget](#free-tier-budget). A pull request that writes rows says how many per message and checks it against the budget there.

Every live check runs against a deployed Worker, driven with `curl`. Every perf check records its baseline first. Every pull request from PR 2d on logs what it adds, as [Logging](#logging) describes.

### Logging

Added on 2026-12-13 at the owner's request: production must be easy to monitor for errors and for timings. The owner's words: "make sure you add logs so it will be easy to monitor production for errors and for timings". This applies to every pull request from PR 2d on.

The shape below and its review rule are a **proposal** the owner has not confirmed (decision 10). PR 2d built it, and this section describes what was built. The rule: a reviewer sends back a new command, alarm path, or connection path that does not log through the shared helper.

- One structured JSON line per command, per pairing, per connection attempt, and later per sync and per alarm run. `wrangler.jsonc` already sets `"observability": { "enabled": true }`, so the lines reach Workers Logs.
- Fields on every line: `kind` (`command`, `connect`, `pairing`, `page`, and in PR 3 `sync` and `alarm`), `outcome` (`ok` or `error`), and on failure `error: { code, message }`. Each kind adds its own: a command line has `name`, `account` and `durationMs`; a pairing line has `method`, `account` and `durationMs`.
- A connection line has `openedBy` (what opened it), `ending`, `openMs` (time to open, absent when it never opened) and `durationMs` (the attempt's whole life, which is what keeps the object billed). PR 2d's endings: `cancelled`, `loggedOut`, `closed`, `restartRequired`, `revoked`, `unlinkFailed`, `failed`, `timeout`. PR 3 adds `drained` and `deadline`.
- Levels: success with `console.log`; a caller's mistake (`params`, `forbidden`, `conflict`) with `console.warn`; a real failure (`internal`, `upstream`, `timeout`, a failed or revoked connection, a failed pairing) with `console.error`, which Cloudflare's issue detection counts. One typed table in `src/log.ts` decides.
- Never log tokens, credentials, auth state, message bodies, JIDs, phone numbers, pairing codes, or QR text. Every string field passes through a redaction. The account-name rule rejects a run of 7 or more digits, because the name is logged and is in every URL.
- One pure builder per kind returns a finished line, and one `log` function writes it. `Account.execute` wraps each command, so a command cannot skip its log line. `Connection` emits one `ended` event per attempt, and the `Account` binds its name to it. The sync and the alarm handler use the same builders. Only `src/log.ts` may write to the console, which lint enforces.
- Unit tests assert each line's exact fields and level, and assert that planted secrets, phone numbers and parameters never appear in any line, on success and failure paths.

### PR 1: scaffold and handshake canary

- [x] Depends on: nothing.
- [x] Files: `package.json`, `wrangler.jsonc`, `tsconfig.json`, `vitest.config.ts`, `src/gateway.ts`, `src/account.ts`, `src/wa/handshake.ts`, `src/wa/ws-shim.ts`, `scripts/extract-wasm.mjs`, `test/ws-shim.test.ts`, `test/gateway.test.ts`, `test/handshake.test.ts`.
- [x] Change: a Worker and an `Account` Durable Object with one internal route that opens a Baileys socket and returns whether WhatsApp issued a pairing ref. Every route requires a bearer token until Cloudflare Access is set up.
- [x] Result: `GET /internal/handshake` returns `{"ok":true}`.
- [x] Unit: the `ws` shim passes open, binary message, close, and error cases against a local WebSocket server. `npm test` runs 10 tests.
- [x] Live: deploy, call the route 10 times over an hour. Pass: 10 of 10 return a pairing ref. This check answers the shared-IP, `CF-Worker`, `Origin`, and production WASM questions. **If it fails, stop and take the Container path.** Result on 2026-12-13: 10 of 10 production calls passed over 61 minutes (366 to 856 ms), and 2 of 2 passed on a CI-built Preview. The operator merged after 6 calls, and the last 4 also passed.
- [x] Perf: startup time from the deploy output under 400 ms. Bundle under 10 MiB. Measured at deploy: 36 ms startup, 6.2 MiB bundle.

### PR 2: session and pairing

- [x] Depends on: PR 1.
- [x] Files: `src/wa/auth-store.ts`, `src/wa/session.ts`, `src/wa/session-state.ts`, `src/wa/connection.ts`, `src/wa/socket-options.ts`, `src/commands/`.
- [x] Change: Baileys auth state on Durable Object SQLite, QR and phone-code pairing, `auth.status`, `auth.logout`, and wacli's revoked-session marker. Commands declare their parameters as valibot schemas.
- [ ] Result: you pair a phone through the API and `auth status` reports paired. Not shown yet: nobody has paired a real phone.
- [x] Unit: key store get, set, and delete round-trip, and a failed write rolls the whole call back. The pairing flow runs against a fake socket: QR and code pairing, the restart after acceptance, both timers, and every logout case. Coverage of `src/` is 100% and `npm test` fails below that.
- [ ] Live: pair a secondary number. Redeploy. Pass: `auth status` still reports paired and the socket reconnects without a new QR.
- [ ] Live: run `auth.logout`. Pass: the phone's linked-devices list no longer shows the device. Record what WhatsApp sends back to the `remove-companion-device` request, so a later change can wait for that answer and report `unlink: 'confirmed'` instead of `'requested'`.
- [ ] Perf: none. Record `skip: no hot path`.
- Note: a device paired before PR 5 does not receive WhatsApp's one-time history sync or its LID mappings, because the session sets `shouldSyncHistoryMessage` to skip them (Baileys warns about this in `Socket/socket.js`). Run the live pairing check with a number you can unlink and pair again later.

### PR 2b: pairing UI

- [x] Depends on: PR 2.
- [x] Files: `src/ui/`, `src/account-name.ts`, `src/http.ts`, `src/gateway.ts`, `src/commands/`, `src/account.ts`, `src/wa/session.ts`, `test/ui*.ts`.
- [x] Change: a server-rendered page on the same Worker, with no client JavaScript. The operator signs in with the API token, starts a QR or phone-code pairing, reads a QR (inline SVG, one stroke per run of dark modules) or a code that refreshes by itself with `<meta http-equiv="refresh">`, can cancel a pairing the phone has not accepted, sees the state, checks the connection and logs the device out. Routes are one table with their access level, command and rendering, and one wrapper puts the security headers on every response and turns a thrown error into an error page. A form post counts as same-origin from `Sec-Fetch-Site: same-origin`, or from an exact `Origin` when the browser sends no `Sec-Fetch-Site`. The session is a stateless signed cookie: signing out clears it in that browser only, and rotating the API token ends every session.
- [x] API changes: `auth.status` reports a pairing in progress as `pairing: { stage: 'requesting', method } | { stage: 'offered', offer } | { stage: 'linking' }`. `auth.start` strips spaces, parentheses, dots, hyphens and a leading `+` from `phone`, then requires 7 to 15 digits. `Account.execute` returns a result typed by the command name.
- [x] Unit: sign-in, cookie expiry and tampering, rotated token, the CSRF matrix with the headers browsers send, every page state, cancel at each waiting stage and not after acceptance, a rejected command call, a QR too long to draw, QR decoded back from the rendered SVG, the code flow end to end, phone normalisation in the schema, logout outcomes, escaping, security headers. Coverage of `src/` stays 100%.
- [ ] Live: deploy, open `/ui`, sign in, pair a secondary number by QR and again by code. Pass: the page reaches "Paired" with no manual reload, and "log out this device" removes it from the phone's linked-devices list.

### PR 2c: service mode

- [x] Depends on: PR 2b.
- [x] Files: `src/service-mode.ts`, `src/commands/define.ts`, `src/commands/registry.ts`, `src/commands/auth.ts`, `src/account.ts`, `src/gateway.ts`, `src/http.ts`, `src/ui/`, `wrangler.jsonc`, `vitest.config.ts`, `test/service-mode.test.ts`, `test/helpers.ts`.
- [x] Change: `SERVICE_MODE` (`read-only` or `read-send`) is a deploy variable, repeated under `previews`, and read only by `readServiceMode`. Every command declares an `effect` (`session`, `outbound`, `fetch`, `local`, `read`). The `execute` that `defineCommand` returns reads the mode from its context and, in read-only mode, refuses any effect outside the allow-list (`session`, `fetch`, `local`, `read`) with the failure code `forbidden` (HTTP 403) before it parses parameters. `commandNamed` refuses a name that is not the registry's own key. `GET /v1/version` and the account page show the mode, and a warning for an unrecognized value.
- [x] Unit: the reader for `read-send`, `read-only`, missing, empty, wrong case, surrounding whitespace and a non-string; the check called on a command defined in the test with a plain context object, refusing `outbound` in read-only before parameter parsing, running it in read-send, running the other four effects in both modes, and refusing an unknown effect or a missing mode; the registry's name-to-effect table; inherited names such as `constructor` refused by the registry and by `Account.execute`; an `Account` built with a `read-send` env; the version and the page in each setting, with the warning escaped. Four parts were broken on purpose, one at a time, and tests failed for each: the allow-list allowing everything, the check removed, the reader returning `read-send` for an unrecognized value, the own-key check removed. Switching `wrangler.jsonc` to `read-send` leaves the suite green, because `vitest.config.ts` pins the test value.
- "A command without an effect does not compile" is enforced by types only. At run time such a command is refused in read-only mode.
- [ ] Live: switch `SERVICE_MODE` to `read-send` in `wrangler.jsonc` on a deployment and deploy. Pass: `GET /v1/version` and the account page change to read and send. Switch it back. Pass: both read only again. Also set the variable in the dashboard, then deploy. Pass: the deploy replaces the dashboard value. That is expected from Wrangler 4.168's config schema (`keep_vars` unset, `PreviewsConfig` not inheriting top-level `vars`) and the configuration docs, and is unverified.
- Carried to PR 7 (send), the second layer: in read-only mode a command is never handed a socket that can send, so a misclassified command still cannot send. Today `Account` hands every command the same session.
- Carried to PR 5 (ingest): what Baileys sends without a command. `AGENTS.md` ("What Baileys sends on its own") has the files and lines.

### PR 2d: structured logs

- [x] Depends on: PR 2c.
- [x] Files: `src/log.ts`, `src/account.ts`, `src/account-name.ts`, `src/wa/connection.ts`, `src/wa/session.ts`, `src/ui/handler.ts`, `.oxlintrc.json`, `scripts/lint-config.test.mjs`, `test/log.test.ts`, `test/helpers.ts`.
- [x] Change: the shared log helper from [Logging](#logging). `Account.execute` logs every command. `Connection` reports every connection attempt and `Session` every pairing, and the `Account` logs both. Only `src/log.ts` writes to the console.
- [ ] Result: each command call and each connection attempt appears as one JSON line in Workers Logs, with its outcome and duration. Not shown until the live check below.
- [x] Unit: the exact fields and level of every kind and ending, durations on the fake clock, a command that throws still logs once, a line that cannot be written leaves the command's result unchanged, the redaction table, 100,000 characters redacted under 20 ms, and planted secrets kept out of every line on success and failure paths. Three leaks were planted one at a time, and tests failed for each: parameters appended to an error message, `redact` skipped, the result attached to ok lines.
- [ ] Live: deploy, call `auth.status` with and without `connect: true`, and call it with a bad parameter. Pass: three lines in Workers Logs with the right outcomes and durations.
- [x] Perf: none. `skip: one console call per run`. `redact` reads at most 1,000 characters: 100,000 characters took about 0.02 ms in Node 22 on 2026-12-13, where the first version took 1.6 s for 64,000.

### PR 3: scheduled and on-demand sync

Changed on 2026-12-13. This pull request used to be a connection supervisor that kept one socket open all day. It now builds the sync that replaces it. Each rule below that the owner has not decided is marked **proposal**, names its decision, and is the default to build if no answer comes.

- [ ] Depends on: PR 2d.
- [ ] Files: `src/wa/sync.ts`, `src/wa/sync-state.ts`, `src/wa/sync-interval.ts`, `src/wa/connection.ts`, `src/wa/socket-options.ts`, `src/wa/session.ts`, `src/commands/sync.ts`, `src/commands/registry.ts`, `src/account.ts`, `src/log.ts`, `wrangler.jsonc`, `test/fake-whatsapp.ts`, `test/sync*.test.ts`.
- [ ] Change: the `sync_state` table, the `sync` command, the alarm handler, `ensureScheduled()`, the done rule, the overlap rules, the backoff, and on-demand connections for commands that connect, as listed below. Delete `SETTLE_MS` and the settle timer in `Connection`: the done rule replaces it.
- [ ] Result: with no client attached, the account syncs on schedule, and `sync` returns fresh state on demand.

**Logging.** The `sync` and `alarm` lines are new kinds in `src/log.ts`, each with its own builder and its failure codes in the level table. The `drained` and `deadline` endings extend `ConnectEnding` in `src/wa/connection.ts`, and `connectLine` decides their outcome. A sync or alarm that runs a command without `Account.execute` writes its own line.

**Where the waiting lives.** A `Sync` class in `src/wa/sync.ts`, on top of `Connection`. `Connection.connect` stays as it is: it resolves on `open`, after at most `CONNECT_WAIT_MS`. `Connection` gains two `ConnectionEvent` variants, `{ type: 'drained' }` from `connection.update` and `{ type: 'activity'; messages: number }` from `ev.process`, and the endings in its log line. `Session` keeps owning the connection. It exposes `connect()` (today's private `#connect`), `end()`, and a listener for `drained` and `activity`. `Sync` owns the run: the join promise, the quiet timer, the deadline, the counters, the `sync_state` writes, and the alarm. `Account` builds it from the session, a `SyncStateStore`, the alarm calls on `ctx.storage`, and the interval. Why a class and not a method on `Connection`: pairing, `auth.logout`, and other commands share `Connection` and none of them need the done rule. A method there would put sync timers and sync state into the class pairing depends on, and the pairing tests would have to fake them.

**The interval.** **Proposal** (decision 11): a deploy variable `SYNC_INTERVAL_MINUTES` in the `vars` block of `wrangler.jsonc`, set to `"15"`. One parser, `syncIntervalMs(env)` in `src/wa/sync-interval.ts`, accepts an integer from 1 to 1440 and returns it in milliseconds. A missing or invalid value returns the 15-minute default, and the next sync's log line carries `intervalFallback: true`. This is the same pattern as `SERVICE_MODE`. A Preview without the variable gets the default. A per-account override is a later option.

**Who arms the alarm.** **Proposal** (decision 12): one idempotent `ensureScheduled()` on `Sync`. When the session is `paired`, it makes the alarm equal `next_sync_at`, first setting `next_sync_at` to now plus the interval if it is null. When the session is anything else, it clears the alarm and `next_sync_at`. It reads `getAlarm()` first and writes only on a difference, so a second call changes nothing. It runs:

- after the session reaches `paired`,
- at the end of every run, after the run writes `next_sync_at`,
- after `auth.logout`,
- when the object starts, inside `ctx.blockConcurrencyWhile` in the `Account` constructor.

An account paired before this pull request has no alarm. An object starts only when a request or an alarm reaches it, so that account is scheduled by its first request after the deploy: any command, or the pairing page's status check (**inferred** from the lifecycle documentation). Each `setAlarm()` is one row written.

**The connection that pairing opens.** Today `SETTLE_MS` in `src/wa/connection.ts` is the only thing that closes it, 30 s after `open`. In this pull request the post-pairing connection becomes the first sync. When the session reaches `paired`, `Sync` adopts the open connection with trigger `pairing`, applies the done rule, records the outcome, and closes it. `SETTLE_MS` and the settle timer go away. History sync is off until PR 5, so this run uses the ordinary rule. PR 5 gives it a longer one.

**When a sync is done.** What Baileys does, **read from source**:

- When WhatsApp has queued stanzas for an offline device, it sends `<ib><offline_preview>`. Baileys answers each preview once with `<offline_batch count="100">` (`Socket/socket.js` about 805-811). Nothing else in Baileys sends `offline_batch`, so Baileys asks for one batch of 100. Whether the server sends the rest of a larger queue unprompted is **unverified**. The busy-gap live check below sends about 150 messages to test it.
- When the server has sent the whole queue, it sends `<ib><offline count="N">`. Baileys flushes its event buffer and emits `connection.update` with `receivedPendingNotifications: true` (`Socket/socket.js` about 832-840). The flag means "the server finished sending", not "Baileys finished processing".
- Offline messages, receipts, notifications, and calls go to a separate queue that Baileys works through asynchronously, ten at a time with a yield between batches (`Utils/offline-node-processor.js`, `Socket/messages-recv.js`). So `messages.upsert` events for offline messages can arrive after the flag. That queue stops when the socket closes (`isWsOpen` in `offline-node-processor.js`).
- Baileys sends the receipt for a message at `messages-recv.js` about 1417, then emits the message later at about 1432 through `upsertMessage`, a buffered function (`Socket/chats.js` about 917). Its `messages.upsert` reaches listeners only when the event buffer flushes. `end()` never flushes the buffer: it calls `ev.destroy()`, which discards buffered events (`Socket/socket.js` about 472-507, `Utils/event-buffer.js` about 173-191).
- **Inferred** from the point above: a message whose receipt went out but whose event is still buffered is dropped by a close in that window, and by a deploy or eviction in the same window. WhatsApp has the receipt and will not send it again. A message still waiting in the offline queue when the socket closes has had no receipt, so WhatsApp should send it again at the next connection (**inferred**). Closing on the flag alone risks the first case.
- With `shouldSyncHistoryMessage` returning false, Baileys goes online right after the flag and does not wait for history (`Socket/chats.js` about 1081-1085). With history on, the first connection waits up to 20 s for a history notification (about 1099-1110). The wait is skipped when `creds.accountSyncCounter > 0` (about 1087-1092), which Baileys raises after that first wait ends. `HISTORY_SYNC_PAUSED_TIMEOUT_MS` (`Defaults/index.js`) is a 120-second timer, restarted on every RECENT history chunk, that emits `messaging-history.status` with `status: 'paused'` when it fires (`Socket/chats.js` about 960-973). It does not say how long history keeps arriving. PR 5 measures that.

The rule (**proposal**, decision 12; **guessed** numbers, measured in the live checks below): a sync is done when the flag has arrived and then no activity event has arrived for a quiet period of 2 s. A hard deadline of 60 s from the start of the run, connect included, ends it anyway. wacli's `sync --once` uses a 30-second idle exit with no flag at all, so 2 s after the flag is the aggressive end of the range.

**Which events count.** The `WaSocket` type in `src/wa/socket-options.ts` exposes only `connection.update` and `creds.update`. It grows Baileys' `ev.process(handler: (events: Partial<BaileysEventMap>) => void): () => void` (`Utils/event-buffer.d.ts` line 13), which hands over one map per emit or flush. Every key in that map other than `connection.update` and `creds.update` is activity and restarts the quiet period. With history off these are `messages.upsert`, `messages.update`, `messages.delete`, `messages.reaction`, `message-receipt.update`, `chats.upsert`, `chats.update`, `chats.delete`, `contacts.upsert`, `contacts.update`, `groups.upsert`, `groups.update`, `group-participants.update`, `presence.update`, `lid-mapping.update`, and `call`, with `messaging-history.set` once history is on. `messagesReceived` counts the messages in `messages.upsert` of either type. Offline messages arrive as `append` (`messages-recv.js` about 1432).

`test/fake-whatsapp.ts` must grow to drive this. `FakeSocket.ev` gains `process`, and every emit goes through one internal map event that feeds both `on` and `process`, as Baileys does (`event-buffer.js` about 36-40). New helpers: `drained()` emits `connection.update` with `receivedPendingNotifications: true`, `deliver(events)` emits one map such as `{ 'messages.upsert': { messages, type: 'append' } }`, and `receive(n)` delivers `n` `append` messages with known ids. The tests drive the quiet period and the deadline with fake timers.

**State.** One row per account, in the account's database beside the auth tables:

	sync_state (one row)
	  last_success_at        INTEGER ms; null until the first ok run
	  last_attempt_at        INTEGER ms; start of the last run that tried to connect
	  last_outcome           TEXT 'ok' | 'partial' | 'failed' | 'cancelled' | 'skipped' | 'interrupted'; null before the first run
	  last_error_code        TEXT; null after ok or partial
	  last_error_message     TEXT; null after ok or partial
	  consecutive_failures   INTEGER, default 0; drives the backoff
	  interrupted_runs       INTEGER, default 0; never reset
	  running_since          INTEGER ms while a run is in flight; null otherwise
	  running_trigger        TEXT 'alarm' | 'command' | 'pairing' | 'connect' while a run is in flight
	  next_sync_at           INTEGER ms; the alarm time; null when the account is not paired
	  newest_message_at      INTEGER ms; null until PR 5 writes messages

A run lives in memory: its trigger, its start time, its counters, and one promise that every caller awaits. `running_since` is its durable trace. The interval is not a column, because it is a deploy variable (decision 11).

Each outcome, what triggers it, and what it writes (**proposal**, decision 12):

| Outcome | Trigger | `last_success_at` | `consecutive_failures` | `next_sync_at` and the alarm |
|---|---|---|---|---|
| `ok` | The flag arrived and the quiet period passed before the deadline. | now | reset to 0 | now + interval |
| `partial` | The deadline passed first, with or without the flag. The rest waits for the next run. | unchanged | unchanged | now + interval |
| `failed` | Socket creation failed, no `open` within `CONNECT_WAIT_MS`, or WhatsApp closed the connection before the rule was met, other than `loggedOut`. | unchanged | +1 | now + interval × 2^failures, capped at 6 hours |
| `failed`, revoked | A `loggedOut` close. The session moves to `revoked` as today. | unchanged | unchanged | null, alarm cleared |
| `cancelled` | `auth.logout` ended the run. | unchanged | unchanged | null, alarm cleared |
| `skipped` | The account was not `paired` when the run started: unpaired, pairing, or revoked. Never connects, and leaves `last_attempt_at` alone. | unchanged | unchanged | null, alarm cleared |
| `interrupted` | At startup `running_since` is set: the run died with the old instance, by a deploy or an eviction. | unchanged | +1, and `interrupted_runs` +1 | now + interval × 2^failures, capped at 6 hours |

`partial` does not count as a failure, because a long queue drained over several runs is progress. `interrupted` does count, so a run that kills the instance every time (memory, CPU) backs off instead of restarting on every start. `last_outcome` holds one value, and the next run overwrites `interrupted` within one interval. The durable record of an interruption is `interrupted_runs` and one log line written when it is detected: `kind: 'sync'`, `syncOutcome: 'interrupted'`, `name` from `running_trigger`, and `durationMs` from `running_since` to the detection.

The cases that touch other state:

- `sync` on an unpaired account: `skipped`, fails with `conflict` ("not paired"), never connects.
- `sync` on a `revoked` account: `skipped`, fails with `conflict` ("session was revoked; run auth.logout, then pair again"), the same wording `src/wa/session.ts` uses for `start`.
- `sync` during a pairing: `skipped`, fails with `conflict` ("a pairing is in progress"). The pairing owns the connection, and that connection becomes the first sync once it pairs.
- `auth.logout` during a sync: the logout ends the connection as today. The run records `cancelled` and every waiting caller gets `conflict` ("logged out during sync").
- `auth.start` during a sync: the account is `paired`, so `Session.start` refuses it with `conflict` as today. A new pairing can start only after a logout, which has already cancelled the run.
- A second `sync` while one runs: it joins and gets the same summary with `joined: true` (**proposal**, decision 8).
- The alarm while a run is in flight: it joins, then `ensureScheduled()` runs.
- A deploy or eviction halfway: `interrupted` at the next start. Message writes are upserts keyed by message id, so the next run converges for everything WhatsApp sends again. The loss window above is the exception.
- The alarm handler catches every error, records it, and calls `ensureScheduled()` itself, so the platform's six automatic retries never fire. With the 6-hour cap a broken account costs at most about 4 connections a day.
- One alarm per object (**documented**, `research/cloudflare-limits.md` section 2). The sync owns it. Later scheduled work, such as media backfill, must share it through stored due times rather than call `setAlarm()` on its own.

**The `sync` command.** No parameters. It returns:

	SyncResult
	  outcome           'ok' | 'partial'
	  trigger           'alarm' | 'command' | 'pairing' | 'connect'
	  joined            boolean; true when this call joined a run already in flight
	  startedAt         number, ms
	  durationMs        number
	  drained           boolean; the receivedPendingNotifications flag arrived
	  ended             'drained' | 'deadline'
	  messagesReceived  number; messages in messages.upsert events
	  eventsReceived    number; activity events of every kind
	  rowsWritten       number; 0 until PR 5
	  newestMessageAt   number | null; null until PR 5
	  lastSuccessAt     number | null
	  nextSyncAt        number | null

`failed`, `cancelled`, and `skipped` return a command failure from `Account.execute`, after the run has written `sync_state`. The codes are the existing `SessionErrorCode` values: `conflict` (not paired, revoked, pairing in progress, logged out during the run), `upstream` (socket creation failed, WhatsApp closed the connection, or WhatsApp revoked the session during the run), and `timeout` (no `open` within `CONNECT_WAIT_MS`).

Until PR 5 nothing is stored. `messagesReceived` and `eventsReceived` count what Baileys emitted during the run, `rowsWritten` is 0, and `newestMessageAt` is null. A message counted before PR 5 is gone: WhatsApp has its receipt and will not send it again (**inferred**).

The sync's log line carries `syncOutcome`, `trigger`, `ended`, `joined`, `messagesReceived`, `eventsReceived`, and `rowsWritten`. Its `outcome` is `ok` for `ok` and `partial`, and `error` otherwise. Connection lines gain the endings `drained` and `deadline`.

The effect `sync` declares (PR 2c) is `fetch`: it reads from WhatsApp and changes nothing the account owner set. But every run sends an `inactive` receipt for each incoming message, which a sender may see. Whether that makes `sync` visible to others, and so whether a `read-only` deploy may run it, is the open question recorded for PR 5. This pull request does not resolve it.

**Commands that connect (PR 7, PR 8, PR 10, PR 11).** `Account.execute` reads each command's declared effect (PR 2c). `read` and `local` commands never connect. `fetch`, `outbound`, and `session` commands connect once before they run. That covers sends (PR 7), `media.retry` and uploads (PR 8), the live account commands (PR 10), and history backfill (PR 11). Each point below is a **proposal** (decision 13):

- A command reuses the connection of a running sync. It does not wait for the drain to finish.
- Without one, it connects, and `Sync` runs a sync with trigger `connect` on that connection: it writes what arrives and updates `sync_state`.
- After the last such command, the connection lingers, then closes: until the done rule is met, and at least 2 s after a send, which is wacli's `--post-send-wait` default for answering retry receipts. A later retry request is answered at the next connection from the stored send (**inferred**).
- `auth.status { connect: true }` becomes a sync with trigger `connect` that reports whether it connected. It no longer holds the socket for 30 s.

- [ ] Unit: against the fake socket in `test/fake-whatsapp.ts`. The interval parser: a missing, non-integer, zero, and too-large value each give 15 minutes and set `intervalFallback`. The done rule: flag then quiet ends the sync, an activity event after the flag extends it, no flag hits the deadline as `partial`. Each row of the transition table, with its `consecutive_failures` and alarm time. Two concurrent `sync` calls open one socket and return the same summary, one with `joined: true`. An alarm during a run joins it. `sync` on an unpaired, revoked, and pairing account fails with `conflict` without connecting. A logout during a run records `cancelled`. A revoked close clears the alarm. A stale `running_since` at startup records `interrupted`, raises `interrupted_runs`, and writes one log line. `ensureScheduled()` arms an account that is paired with no alarm, clears an unpaired one, and writes nothing on a second call. A completed pairing runs the first sync on the pairing connection and closes it with no 30-second settle. The backoff sequence, its cap, and a reset after `ok`. The alarm handler never throws. A send during a sync reuses its socket, and a send without one connects once and lingers.
- [ ] Live: pair a secondary number (decision 4). Quiet gap: sync, wait one interval with nothing sent, sync. Busy gap: send about 150 messages to the account from a second phone while it is offline, then run one sync. Pass: that sync reports every message sent, counted from Baileys' `messages.upsert` events, with ids that match what the phone sent. If it reports about 100, record whether the next sync gets the rest: that answers whether the server sends past the one batch Baileys asks for.
- [ ] Live: 24-hour schedule soak at the default interval, with one deploy in the middle and a message sent to the account during the deploy. Pass: every alarm in the 24 hours ran and is in the logs, every sync but the one cut by the deploy recorded `ok`, the cut one appears as `interrupted`, and the next sync after the deploy counts the message sent during it. **If WhatsApp does not deliver everything queued, stop.**
- [ ] Live: leave the account unsynced for the longest gap you can wait for (at least 24 hours), with messages sent during it. Pass: the next sync counts all of them. This is the only evidence for the largest safe interval.
- Note: this pull request counts messages but does not store them. PR 5 writes them. Until PR 5 lands, every sync takes WhatsApp's queue and drops it, so run these checks only on a number whose messages you do not need. PR 5 repeats the busy-gap check against the store.
- [ ] Perf: metric is the duration of one sync from the logs, after a quiet gap and after the busy gap, and billed GB-s per day for the account from the dashboard. Baseline: 3.8 GB-s for the 30-second probe in PR 2. Pass: a quiet-gap sync under 10 s (1.25 GB-s at 128 MB), and billed duration per day under about 120 GB-s at a 15-minute interval, which is 96 syncs at that target and leaves room for about 108 accounts on the Free plan's 13,000 a day. Record both numbers here, and correct [Cost of the sync](#cost-of-the-sync) with them.
- [ ] Perf: no timer outlives `end()`. Metric: billed duration over a stretch of idle intervals minus the logged sync durations × 0.125 GB. Pass: about 0. A remainder means a timer or other pending work kept the object in memory between syncs ([Cost of the sync](#cost-of-the-sync) names Baileys' candidates). Whether the dashboard resolves a single interval is **unverified**; if not, compare over a day.
- Note: `SyncStateStore` creates `sync_state` in this pull request, with `CREATE TABLE IF NOT EXISTS` and its one row, beside the auth tables, the way `AuthStore` creates its tables. When the store is wired into the `Account` (PR 5), the auth tables and `sync_state` join the store's schema step.

### PR 4: store

The store is 135 exported Go methods, so it lands in two slices. Both use the same oracle: `tools/fixtures/fixturegen.go` replays a scenario of store calls through wacli's real Go store, and the tests replay the same calls through the port. Every return value, every error message, and the full dump of every table must be equal. `npm run fixtures` regenerates the goldens and needs Go. The tests do not.

The schema is one generated creation step, not wacli's 46 historical migrations. No Durable Object has an old store to upgrade. The generator dumps the schema that real wacli creates: 41 tables, 41 indexes, and 45 triggers.

#### PR 4a: oracle, schema, and the core tables

- [x] Depends on: PR 1.
- [x] Files: `tools/fixtures/**`, `src/store/**`, `test/store/**`, `test/fixtures/store/**`.
- [x] Change: the oracle tooling, the generated schema, and the methods from `chats.go`, `contacts.go`, `groups.go`, `messages.go`, `search.go`, `starred.go`, and `unread.go`. Search forces FTS-first.
- [x] Result: 67 of 135 methods ported. `test/store/methods.ts` lists all 135, with the rest marked `'todo'`.
- [x] Unit: 35 scenarios with 1,370 oracle calls pass. A parity test fails if the method table drifts from the Go method list. Planted bugs in the upsert rules and in the default page size are caught.
- [ ] Live and perf: not in this slice. The store is not wired into the `Account` object yet.

#### PR 4b: the remaining 68 methods

- [ ] Depends on: PR 4a.
- [ ] Change: polls, calls, receipts, read receipts, locations, status messages, media, labels, member labels, mentions, edit history, the change journal, arrivals, retrieval, app state, history coverage, and diagnostics.
- [ ] Result: no `'todo'` left in `test/store/methods.ts`.
- [ ] Unit: scenarios for every method, including the cases 4a could not reach: receipt counts, diagnostics, local media paths, and the poll and location cascades in `DeleteChat` and `PurgeMessage`.
- [ ] Live: load a 100,000-message seed into a deployed object. Pass: search returns the fixture's rows.
- [ ] Perf: metric is search time with a chat filter at 100,000 messages. Baseline measured locally: 0.6 to 1.8 s with wacli's plan. Fails above 100 ms.

Carried from the review of 4a:

- Decide how rows of verbatim SQL are read: by position, like Go's `Scan`, or always through aliases. Then remove keys that are expression text, such as `r.int('COUNT(1)')`.
- Split `messages-query.ts`, and reuse its query builder in `chats.ts` and `groups.ts`.
- Name the repeated SQL fragments.
- Move the params types into their domain files.
- Mask wall-clock columns when goldens are written, so goldens are deterministic and `tools/` stops importing `test/`.
- The comparison cannot tell a Go nil slice from an empty one. This matters when JSON output is ported.
- `ensureSchema` returns as soon as `schema_migrations` exists, so a later schema change needs a version check.
- `goQuote` escapes less than Go's `%q` for non-printable Unicode.
- Table dumps cannot tell REAL from INTEGER.
- Search with the FTS index forced first is unmeasured at 100,000 messages.
- `attachMessageDiagnostics` and `attachMessageMentions` run two queries per returned row, as in Go: 101 statements for a page of 50.
- Rows that only Go or unported methods write are tested by planting them with the `$exec` scenario step. If an import of an existing wacli database is built, add scenarios for the legacy rows that migration code leaves behind.
- `messageContext` attaches the extras to the target message twice.
- `deleteChatsOlderThan` recomputes the stale-chat grouping five times, once per statement.

### PR 5: ingest

- [ ] Depends on: PRs 3 and 4.
- [ ] Carried from PR 2c, an open question: can the delivery receipts be withheld in read-only mode without breaking message delivery? Baileys sends a receipt of type `inactive` for every incoming message (`node_modules/baileys/lib/Socket/messages-recv.js` lines 1413 to 1417, `sendActiveReceipts` false from line 39) and presence `unavailable` on every open (`node_modules/baileys/lib/Socket/chats.js` line 1065, with `markOnlineOnConnect: false` in `src/wa/socket-options.ts`). Answer it, then make the account page's read-only text match.
- [ ] Files: `src/ingest/*.ts`.
- [ ] Change: Baileys events to store writes for messages, receipts, edits, reactions, revokes, chats, contacts, groups, polls, calls, and bounded history sync. Writes happen inside the sync that received the events, and the sync summary reports `rowsWritten` and `newest_message_at`. Turn history sync on (`shouldSyncHistoryMessage` in `src/wa/socket-options.ts`), and give the first sync after pairing its own done rule, since history chunks arrive after the queue flag and how long they keep coming is unmeasured (PR 3).
- [ ] Result: messages you receive on the phone appear in `messages list` after the next sync.
- [ ] Unit: recorded Baileys event payloads in, expected rows out, for each event type wacli handles. The same event written twice leaves one row, so a sync cut by a deploy converges on the next run.
- [ ] Live: pair, receive a text, an image, an edit, a reaction, and a revoke, then sync. Pass: each shows the same fields as Go wacli run against the same account.
- [ ] Live: repeat PR 3's busy-gap check. Pass: all of the about 150 messages are in the store after one sync, or after as many syncs as PR 3 found the queue needs.
- [ ] Live: pair a fresh device with history on and let the first sync run. Pass: the history WhatsApp pushes is in the store, and a second sync adds nothing old. This is the only check that WhatsApp delivers a first history sync to a device that disconnects between syncs.
- [ ] Perf: metric is peak memory and CPU time during the first history sync, from the object's logs. Fails above 100 MB or 60 s of CPU in one event. If it fails, turn off full history and rely on PR 11. Also record rows written per stored message, which sets the Free plan's 100,000 rows-a-day limit in messages (decision 7).

### PR 6: read API

- [ ] Depends on: PR 4.
- [ ] Files: `src/commands/registry.ts`, `src/commands/messages.ts`, `chats.ts`, `contacts.ts`, `groups.ts`, `calls.ts`, `labels.ts`, `poll.ts`.
- [ ] Change: the command registry and every local-read command. Reads never connect. If PR 3 has landed, every read response carries the last successful sync time (decision 8).
- [ ] Result: `POST /v1/accounts/default/commands/messages.search` returns wacli's JSON.
- [ ] Unit: the PR 4 golden fixtures, through the HTTP route.
- [ ] Live: the same calls against the deployed Worker behind Access. Pass: a request without the service token gets 403.
- [ ] Perf: p50 of `messages.list` under 50 ms at 100,000 messages.

### PR 7: send

- [ ] Depends on: PR 5. Review-gated. Carries the second layer of read-only mode from PR 2c.
- [ ] The first `outbound` command adds the HTTP-level test of the 403 in read-only mode. Until then no production command can reach it through the gateway; `HTTP_STATUS` maps every failure code by type.
- [ ] Files: `src/send/*.ts`, `src/commands/send.ts`, `src/commands/messages-write.ts`.
- [ ] Change: the send slot, intent ledger, retry rule, warm-up, spacing, and the text, reaction, location, contact, poll, select, edit, revoke, delete, and forward builders. Sends are `outbound` commands and connect on demand through PR 3's path for commands that connect. A send that connects also drains and stores the offline queue (**proposal**, decision 13).
- [ ] Result: a sent text arrives and appears in the store after WhatsApp accepts it.
- [ ] Unit: port wacli's send tests, including `retry_uncertainty_test.go` and `send_queue_deadline_test.go`. A simulated disconnect after dispatch must not resend.
- [ ] Live: send each message type to a second phone you own, once with no sync running and once during a sync. Pass: each arrives once.
- [ ] Perf: none. Record `skip: human-paced`. The logs from PR 2d record how long each send held the connection.

### PR 8: media

- [ ] Depends on: PR 5.
- [ ] Files: `src/media/*.ts`, `src/commands/media.ts`, `src/commands/send-media.ts`, R2 binding in `wrangler.jsonc`.
- [ ] Change: streaming download to R2, the phone re-upload retry flow, backfill through a Queue, and upload for file, sticker, status, and voice. Download and backfill fetch from the CDN with the stored direct path and media key and never connect to WhatsApp. Retry and upload connect to WhatsApp on demand (PR 3).
- [ ] Result: `media.download` returns the same bytes the phone shows.
- [ ] Unit: decrypt a recorded encrypted blob and match its `file_sha256`. Reject a blob with a bad MAC.
- [ ] Live: download a 50 MB video. Pass: SHA-256 matches the message row.
- [ ] Perf: metric is peak memory during that download. Fails above 64 MB, which would mean the stream buffers.

### PR 9: events out

- [ ] Depends on: PR 5.
- [ ] Files: `src/events/*.ts`, Queue binding and consumer.
- [ ] Change: webhook delivery through a Queue with wacli's payload and signature, and `messages.wait` polling SQLite with a capped timeout. Changed on 2026-12-13: events reach the webhook in a batch per sync, and the hibernatable event stream is out of scope unless you choose it (decision 9). `chat_presence` webhook events are sent only for presence seen during a connection.
- [ ] Result: a received message reaches a webhook receiver after the next sync, and wakes a waiting `messages.wait`.
- [ ] Unit: the signature matches wacli's for the same body and secret. History-sync messages produce no webhook. A sync that writes 50 messages enqueues 50 webhook events.
- [ ] Live: point the webhook at a receiver that fails twice. Pass: the third delivery succeeds and carries the same event id.
- [ ] Perf: metric is billed duration of a `messages.wait` that times out. Pass: it is no longer than its capped timeout.

### PR 10: live account commands

- [ ] Depends on: PR 7.
- [ ] Files: `src/commands/groups-admin.ts`, `chats-state.ts`, `contacts-save.ts`, `channels.ts`, `presence.ts`, `profile.ts`.
- [ ] Change: group administration, chat state, contact save, channels, presence, and profile commands. Close or document each Baileys gap listed above. Each connects on demand (PR 3). `presence.subscribe` returns what arrives within its `wait`, and nothing after the connection closes. Typing indicators last only while the connection lingers.
- [ ] Result: each command changes what the phone shows.
- [ ] Unit: parameter validation and store updates for each command.
- [ ] Live: one scripted pass over a test group: create, rename, add, promote, set picture, leave. Pass: the phone shows each change.
- [ ] Perf: none. Record `skip: human-paced`.

### PR 11: history and upkeep

- [ ] Depends on: PR 5.
- [ ] Files: `src/history/*.ts`, `src/commands/history.ts`, `store.ts`, `doctor.ts`.
- [ ] Change: on-demand backfill with wacli's limits (50 per request, 100 requests, LID-then-phone retry), storage caps, cleanup, stats, and a `doctor` that reports the stored sync state, the next alarm, and FTS state. Backfill connects on demand (PR 3) and holds one connection for the whole run. wacli waits up to 60 s per request, so 100 requests can hold the object for up to 100 minutes of billed duration. Cap requests per call, and log the duration.
- [ ] Result: `history.backfill` for one chat adds older messages.
- [ ] Unit: the request planner and the storage-cap rules, from wacli's tests.
- [ ] Live: backfill one chat by 500 messages. Pass: `history.coverage` moves back and no duplicate rows appear.
- [ ] Perf: database size after backfill against the 10 GB cap, with projected headroom.

### PR 12: clients and accounts

- [ ] Depends on: PR 6, and your answer to decision 1. Review-gated.
- [ ] Files: `src/commands/accounts.ts`, plus `cli/` or `src/mcp.ts`.
- [ ] Change: the account registry, and the client you chose.
- [ ] Result: the chosen client lists, searches, and sends through the Worker.
- [ ] Unit: the client's command table is generated from the registry, so they cannot drift.
- [ ] Live: run wacli's quickstart flow from `docs/quickstart.md` through the new client.
- [ ] Perf: none. Record `skip: thin client`.

## What stays unproven after this plan

- WhatsApp's tolerance for this client from Cloudflare's network. PR 1 and PR 3 test acceptance. Nothing tests a ban that arrives weeks later.
- Baileys' behavior parity with `whatsmeow` for each of the 70 methods. I checked that the functions exist, not that they behave the same.
- Go compiled to WASM as an alternative. Not measured.
- Production numbers. Every timing here came from local `workerd`.
- The real duration of a sync, after a quiet gap and after a busy one. The cost table assumes 3.8 GB-s per sync, the one measured connection. PR 3 measures it.
- Whether frequent connect and disconnect cycles raise ban risk. There is no evidence either way. Nobody has measured how WhatsApp treats 96 or 288 short connections a day from a datacenter IP.
- Whether WhatsApp reliably queues everything for a device that is offline most of the time. How long it keeps undelivered messages is not documented. PR 3 tests gaps up to the longest one it waits for, and nothing longer.
- Whether a first history sync reaches a device that disconnects between syncs. The plan pairs with history sync off until PR 5, which tests it once.
- Whether closing the socket after the drain rule ever loses a message. Baileys sends the receipt for a message before its buffered `messages.upsert` reaches listeners, and `end()` discards the buffer instead of flushing it (**read from source**, PR 3). **Inferred:** a close, a deploy, or an eviction between the receipt and the flush loses that message. The quiet period makes the window small, not empty.
- Whether alarms run on the Free plan. The documentation does not say (decision 7). A deployed alarm that fires settles it.
- Free tier items from [Free tier budget](#free-tier-budget), each observable only on the deployed account unless it says otherwise:
	- Whether the Cloudflare account is on the Workers Free plan today. Every live result so far, the 10 of 10 handshakes included, may have run on Paid. Check the plan in the dashboard before trusting any of them for Free.
	- Which CPU limit a Durable Object gets on Free: 30 s per event, as the limits table says, or 10 ms, as the same page's FAQ implies. Settle it with the invocation logs' `cpuTimeMs` for the `Account` during a sync on a Free account.
	- Whether billing counts FTS5 shadow-table writes. The cursor counts 1 row per FTS5 insert while the shadow tables gain at least 2. Compare the dashboard's rows written for a day against the sum of the sync lines' `rowsWritten`.
	- Real billed duration per sync and per day (PR 3's perf check), and whether frames received on an outbound WebSocket are billed as requests at 20:1.
	- What the service sees when a daily allowance runs out: which call fails, with what error, and whether auth state survives a failed write. Nobody has run an account to the limit.
	- Storage per object on Free: 1 GB (limits FAQ) or 10 GB (limits table).
	- Whether R2's subscription checkout needs a payment method, and whether Preview URLs and Workers Builds have conditions on Free beyond the limits read. What Workers Builds does at its monthly limit is not documented.
	- Whether `wrangler tail` counts toward the 0.5 GB a day of log ingestion.
	- Gateway CPU in `workerd`: the 7 to 9 ms for a first QR draw was measured in Node, not in a Worker.
	- The rows-written and gateway CPU numbers can be rerun with the scripts in `spikes/free-tier/`. Its README says how. Neither runs in CI.

## Rerun the spikes

The spike is throwaway code. Do not build on it.

1. Go to `spikes/workerd-baileys/`.
2. Clone wacli where the generator expects it:

	```bash
	git clone --depth 1 https://github.com/openclaw/wacli .cache/wacli
	```

3. Install and generate the WASM and schema modules:

	```bash
	npm install && npm run gen
	```

4. Start local `workerd`:

	```bash
	npm run dev
	```

5. In another terminal, call the three routes:

	```bash
	curl localhost:8790/qr
	```

	```bash
	curl "localhost:8790/sql?n=100000"
	```

	```bash
	curl "localhost:8790/crypto?mb=100"
	```

6. Run the native SQLite control:

	```bash
	npm run control
	```

`/qr` opens a real connection to WhatsApp and asks for a pairing ref. It does not pair an account. `npm run dev:stock` shows the unpatched failure.
