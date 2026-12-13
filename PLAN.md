# Plan: port wacli to JavaScript on Cloudflare Workers

Status: plan only. Nothing here is implemented except the throwaway spikes in `spikes/workerd-baileys/`.
Written 2026-12-13 against `openclaw/wacli` at commit `78c5713a` and Cloudflare docs fetched the same day.

## What this plan delivers

A WhatsApp client that runs entirely on Cloudflare and keeps wacli's behavior: pair a device, sync it on a schedule and on demand, store messages in SQLite with full-text search, send messages, and fetch media.

**Changed on 2026-12-13: scheduled sync replaces the always-open socket.** The first version of this plan held one WhatsApp socket open all day per account, like `wacli sync --follow`. An outbound WebSocket cannot hibernate, so that keeps the object billed for duration all day: 10,800 GB-s a day per account at 128 MB, against 13,000 GB-s a day on the Free plan (see [Cost of the sync](#cost-of-the-sync)). The owner chose this instead:

- A Durable Object alarm runs every X minutes (a per-account setting). It connects, drains what WhatsApp queued while the device was offline, writes it to SQL, and disconnects.
- A `sync` command runs the same thing on demand, in addition to the schedule.
- Reads touch only SQL. Sends and other live commands connect on demand.

The price is latency and live presence. A message reaches the store at the next sync, not when it arrives. Typing and contact presence exist only while a connection is open. Every section below was updated for this. Proposals the owner has not confirmed are listed under [Decisions for you](#decisions-for-you).

The port is not a translation of Go to JavaScript. wacli is 42,000 lines of Go on top of `whatsmeow`, which implements the WhatsApp Web protocol. No JavaScript build of `whatsmeow` exists. The port swaps `whatsmeow` for Baileys (`baileys@7.0.0-rc14`), rebuilds wacli's store and command logic on top of Baileys, and replaces the CLI process model with one Durable Object per WhatsApp account.

Three labels mark every claim below:

- **Measured** means I ran it in local `workerd` on 2026-12-13. Timings are single runs on one Mac, so treat them as order of magnitude.
- **Documented** means Cloudflare's docs say so. The source is in `research/cloudflare-limits.md`.
- **Inferred** means neither. Each inferred item has a check in a PR below.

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
| Cost | Scheduled sync: duration only while a sync or a live command runs. A real sync's duration is unmeasured. With the one measured connection (about 3.8 GB-s), a 15-minute interval is about 365 GB-s a day per account, against 13,000 a day on the Free plan (**documented** allowance, inferred arithmetic; see [Cost of the sync](#cost-of-the-sync)). An always-open socket would be 10,800 GB-s a day. | About $1.70 to $6.90 a month on top of the $5 plan, by the research agent's arithmetic, for a container running all day. **Documented:** Containers are not available on the Free plan. |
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
	                              ├─ alarm: scheduled sync every X minutes (a setting)
	                              ├─ Baileys socket, open only during a sync or a live command
	                              │     └─ outbound WebSocket ──> web.whatsapp.com
	                              └─ reads answer from SQLite and never connect
	                                     |                         |
	                                     v                         v
	                              R2 bucket: media          Queue: webhook delivery, media jobs

Changed on 2026-12-13: the alarm used to be a 5-minute heartbeat for an always-open socket, and the object also served a hibernatable WebSocket event stream to clients. The reason for the change is in [What this plan delivers](#what-this-plan-delivers). The event stream is now a proposal (decision 9).

### One Durable Object per account

The object is the single writer for one WhatsApp account. It replaces three wacli mechanisms at once: the file lock, the Unix socket, and the mutex-based write sequencer. JavaScript in a Durable Object runs one event at a time and SQLite calls are synchronous, so ordering comes from the runtime.

Use Durable Object SQLite, not D1. The socket and the database must commit together. Both cap at 10 GB. Durable Object storage costs $0.20 per GB-month against $0.75 for D1, rows can be 8 MB against 2 MB, and D1 cannot re-import an FTS5 export (all **documented**).

### Sync lifecycle

Changed on 2026-12-13. This section used to describe an always-open socket kept alive by a 5-minute alarm. PR 3 holds the details of what replaces it.

1. Pairing arms the alarm. Logout, a revoked session, and a failed pairing clear it. An unpaired account has no alarm and never connects on its own.
2. The alarm runs one sync and re-arms itself for the next interval. The interval is a per-account setting.
3. A sync connects, waits until WhatsApp has delivered what it queued while the device was offline, writes it to SQLite, and disconnects. Baileys tells the object when the queue is delivered: `connection.update` with `receivedPendingNotifications: true` (**read from source**, details in PR 3).
4. The `sync` command runs the same sync on demand. A sync already running is joined, not repeated.
5. Reads answer from SQLite and never connect. Sends and other live commands connect on demand, reuse the connection of a running sync, and disconnect after a short linger.
6. Deploys, runtime updates, and placement moves end a running sync with no shutdown hook (**documented**). The next sync converges. WhatsApp delivers messages queued while offline (**inferred**, checked in PR 3).

**Documented:** an alarm handler has a 15-minute wall-time limit, and a thrown alarm is retried up to 6 times with backoff from 2 s ([alarms](https://developers.cloudflare.com/durable-objects/api/alarms/), [limits](https://developers.cloudflare.com/durable-objects/platform/limits/), fetched 2026-12-13). A sync must finish well inside 15 minutes, and the handler must catch its own errors so the platform's retries do not multiply connections.

Set `limits.cpu_ms` to 300000 for the object. The default is 30 s per event. Whether the Free plan allows that setting is unverified: the limits page lists no plan difference for Durable Object CPU.

### Cost of the sync

All figures are per account, at the 128 MB that Durable Object duration is billed at. Allowances are **documented** on the [Durable Objects pricing page](https://developers.cloudflare.com/durable-objects/platform/pricing/) (modified 2026-12-11) and the [Workers pricing page](https://developers.cloudflare.com/workers/platform/pricing/) (modified 2026-12-08), both fetched 2026-12-13. The arithmetic is **inferred**.

| Allowance | Free plan | Paid plan ($5 a month minimum) |
|---|---|---|
| Durable Object duration | 13,000 GB-s a day | 400,000 GB-s a month, then $12.50 per million GB-s |
| Durable Object requests (alarm invocations count) | 100,000 a day | 1 million a month, then $0.15 per million |
| SQLite rows read | 5 million a day | 25 billion a month |
| SQLite rows written (each `setAlarm()` is one) | 100,000 a day | 50 million a month |
| SQLite stored data | 5 GB in total | 5 GB-month, then $0.20 per GB-month |
| Storage per object | 1 GB in the limits FAQ, 10 GB in its table: the page contradicts itself | 10 GB |
| CPU per Durable Object event | 30 s default, up to 5 min. No plan difference listed. | same |
| CPU per Worker invocation (the gateway) | 10 ms | 30 s default |

**Documented:** the Free plan can create only SQLite-backed Durable Objects, so the storage backend is available. Whether alarms work on the Free plan: not stated on the alarms or limits pages. The pricing page counts alarm invocations as requests, which suggests they do (**inferred**, unverified).

Duration per day. The only measured number is about 3.8 GB-s for an `auth.status` probe that connects and stays up for the 30-second settle (PR 2). **A real sync's duration is unmeasured.** The table assumes each sync costs the same 3.8 GB-s. Between syncs the object has no socket and no pending I/O. **Documented:** an object that is idle and eligible for hibernation is not billed for duration. **Inferred:** the idle time between syncs is therefore free.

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

### How long a device may stay offline

WhatsApp's help center, fetched 2026-12-13:

- [About linked devices](https://faq.whatsapp.com/378279804439436/?locale=en_US): "We'll also automatically disconnect linked devices after 30 days of inactivity."
- [About linked devices on the WhatsApp Business app](https://faq.whatsapp.com/647349420360876/?locale=en_US): "Linked devices work without your phone online, but will log out if your phone is unused for over 14 days." The same page repeats the 30-day rule.

The "about two weeks" figure is about the phone, not the linked device. Neither page defines "inactivity". Any sync interval under a day stays far inside both limits, so the logout rules do not bound the interval (**inferred**). How long WhatsApp keeps undelivered messages for an offline device is not documented. That is the real bound, and PR 3 measures it only up to the longest gap it tests.

### Storage

- **Auth state.** Two tables: `auth_creds` (one row) and `signal_keys(type, id, value)`. They implement Baileys' `AuthenticationState`. Every key write commits before the object acknowledges the frame that caused it.
- **Message store.** wacli's `schema.sql` and migrations, unchanged. Keeping the schema lets wacli's own queries serve as the test oracle.
- **Size.** **Measured:** 100,000 synthetic 12-token messages take 57 MB including the FTS index. Real messages differ, so measure again in PR 5.
- **Limits to design for.** **Documented:** 100 bound parameters per statement, 100 KB per statement, and LIKE patterns of at most 50 bytes. Batch `IN (...)` lists, and do not rely on wacli's LIKE fallback search.

### Sending

One serialized send slot inside the object, as in wacli's daemon. A send connects on demand, or reuses the connection of a running sync, and disconnects after a short linger (PR 3). Port these rules exactly, with their tests:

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
| `sync` (scheduled and on demand, no `--follow`); `sync health` becomes a report of the stored sync state | 2 | socket events, `receivedPendingNotifications` | Durable Object, alarm | 3 |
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
- **`sync health`.** wacli probes the running sync's transport with a ping. With no long-lived transport there is nothing to probe. The port reports the stored sync state instead: last success, last attempt and outcome, consecutive failures, next alarm.
- **Presence and typing.** `presence.typing` and `presence.paused` still work as live commands, but the indicator lasts only while the connection lingers. `presence.subscribe` answers only while connected, because WhatsApp sends presence only to devices shown as online (`research/wa-layer-inventory.md` section 5.4). Contact presence and `chat_presence` webhook events between syncs are lost.
- **Online status and receipts.** The socket is built with `markOnlineOnConnect: false` (`src/wa/socket-options.ts`), so Baileys announces `unavailable` on every open (`Socket/chats.js` in Baileys, **read from source**). The account never appears online to contacts, before or after this change. What changes is that delivery receipts go out only during a sync: Baileys sends the receipt for each message as it processes it (`Socket/messages-recv.js`, **read from source**), so a sender sees a message as delivered at the next sync, not on arrival. Read receipts go out only from `chats.mark-read`. A read-only mode still sends delivery receipts whenever it syncs.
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
7. **Free plan only?** You chose the scheduled sync to save cost, but you have not said "Free plan only". The plan so far assumed the $5 Workers Paid plan. [Cost of the sync](#cost-of-the-sync) has the arithmetic for both plans at 5, 15, and 60 minutes. On duration alone, both plans hold about a dozen accounts at a 5-minute interval and well over a hundred at 60 minutes, if a sync costs what the measured probe cost. On the Free plan the tighter limits are likely 100,000 rows written a day, 5 GB of storage in total, 10 ms of gateway CPU, and alarms, whose Free availability is not documented. Default interval: 15 minutes. Default plan: build so the Free plan works and measure in PR 3, then decide.
8. **Sync result and staleness.** Proposed in the side conversation, not confirmed:
	- `sync` returns a summary: messages received, rows written, newest message time, duration, and outcome.
	- A second `sync` call during a running sync joins it and gets the same summary, instead of starting another.
	- Every read reports the time of the last successful sync, so a caller can tell how stale the data is.
	Default: all three. PR 3 builds the first two and stores the time. PR 6 adds it to every read response.
9. **Event stream.** With events in batches per sync, a hibernatable WebSocket stream adds little over webhooks plus polling. Default: drop it from PR 9, keep webhooks and `messages.wait`, and add the stream later if a client needs push.
10. **Log format.** Proposed, not confirmed: the structured log line in [Logging](#logging). Default: build it as proposed in PR 2c.

## Pull requests in landing order

	PR 1 scaffold ─┬─> PR 2 session ──> PR 2c logs ──> PR 3 sync ─┬─> PR 5 ingest ─┬─> PR 7 send ──> PR 10 live admin
	               │                                               │                ├─> PR 8 media
	               └─> PR 4 store ─────────────────────────────────┘                ├─> PR 9 events out
	                        └─> PR 6 read API ──> PR 12 clients                     └─> PR 11 history, upkeep

- PR 2c is small and lands before PR 3, so the sync logs from its first deploy.
- PR 4 depends only on PR 1 and can run in parallel with PRs 2, 2c, and 3.
- PR 6 depends only on PR 4 and can run in parallel with PR 5, on fixtures.
- PRs 7, 8, 9, and 11 are independent of each other after PR 5.
- Review-gated before merge: PR 2 (pairing flow), PR 7 (anything that sends), PR 12 (client interface).

Every live check runs against a deployed Worker, driven with `curl`. Every perf check records its baseline first. Every pull request from PR 2c on logs what it adds, as [Logging](#logging) describes.

### Logging

Added on 2026-12-13 at the owner's request: production must be easy to monitor for errors and for timings. This applies to every pull request from PR 2c on. A new command, alarm path, or connection path that does not log through the shared helper fails review.

The shape below is a proposal the owner has not confirmed (decision 10).

- One structured JSON line per command, per sync, per connection attempt, and per alarm run, written with `console.log`. `wrangler.jsonc` already sets `"observability": { "enabled": true }`, so the lines reach Workers Logs.
- Fields on every line: `kind` (`command`, `sync`, `connect`, or `alarm`), `name` (the command name or the sync trigger), `account`, `outcome` (`ok` or `error`), `durationMs`, and on failure `error: { code, message }`.
- A sync also logs `messagesReceived` and `rowsWritten`. A connection attempt also logs how it ended (`drained`, `deadline`, `closed`, `loggedOut`).
- Never log tokens, credentials, auth state, message bodies, JIDs, or phone numbers. Account names are logged, so do not name an account after a phone number.
- One small shared helper writes every line. `Account.execute` wraps each command in it, so a command cannot skip its log line. The sync, the connection, and the alarm handler call the same helper.
- Unit tests assert each line's fields and assert that a planted secret, body, or phone number never appears in any line.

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

### PR 2c: structured logs

- [ ] Depends on: PR 2.
- [ ] Files: `src/log.ts`, `src/account.ts`, `src/wa/connection.ts`, `test/log.test.ts`.
- [ ] Change: the shared log helper from [Logging](#logging). `Account.execute` logs every command. `Connection` logs every connection attempt.
- [ ] Result: each command call and each connection attempt appears as one JSON line in Workers Logs, with its outcome and duration.
- [ ] Unit: the fields of a success line and a failure line. A command that throws still logs once. A planted token, message body, and phone number never appear in a line.
- [ ] Live: deploy, call `auth.status` with and without `connect: true`, and call it with a bad parameter. Pass: three lines in Workers Logs with the right outcomes and durations.
- [ ] Perf: none. Record `skip: one console.log per call`.

### PR 3: scheduled and on-demand sync

Changed on 2026-12-13. This pull request used to be a connection supervisor that kept one socket open all day. It now builds the sync that replaces it.

**Data shape first.** Sync state is one row per account in the account's database, beside the auth tables:

	sync_state (one row)
	  interval_ms           the schedule, a setting; default 15 minutes (decision 7)
	  last_success_at       ms; null until the first successful sync
	  last_attempt_at       ms
	  last_outcome          'ok' | 'partial' | 'failed' | 'interrupted' | 'skipped'
	  last_error            { code, message } of the last failure; null after a success
	  consecutive_failures  drives the backoff
	  running_since         ms while a sync runs; null otherwise
	  newest_message_at     newest message timestamp seen by any sync (stored once PR 5 writes messages)

A sync run lives in memory only: its trigger (`alarm`, `command`, or a live command that connected), its start time, its counters (messages received, rows written), and one promise that every caller awaits. `running_since` is the durable trace of a run. If the object starts and finds it set, the run died with the old instance (a deploy or an eviction), and the next run records `interrupted` for it.

- [ ] Depends on: PR 2c.
- [ ] Files: `src/wa/sync.ts`, `src/wa/sync-state.ts`, `src/wa/connection.ts`, `src/wa/session.ts`, `src/commands/sync.ts`, `src/account.ts`.
- [ ] Change: the `sync_state` row, the `sync` command, the alarm handler, the done rule, the overlap rules, the backoff, and on-demand connections for live commands, as listed below. Delete `SETTLE_MS` and the settle timer in `Connection`: the done rule replaces it.
- [ ] Result: with no client attached, the account syncs on schedule, and `sync` returns fresh state on demand.

**When a sync is done.** What Baileys does, **read from source** in the installed `baileys@7.0.0-rc14`:

- When WhatsApp has queued stanzas for an offline device, it sends `<ib><offline_preview>`. Baileys answers with `<offline_batch count="100">`, so the queue arrives in batches (`lib/Socket/socket.js`).
- When the server has sent the whole queue, it sends `<ib><offline count="N">`. Baileys flushes its event buffer and emits `connection.update` with `receivedPendingNotifications: true` (`lib/Socket/socket.js`). The flag means "the server finished sending", not "Baileys finished processing".
- Offline messages, receipts, notifications, and calls go to a separate queue that Baileys works through asynchronously, ten at a time with a yield between batches (`lib/Utils/offline-node-processor.js`, `lib/Socket/messages-recv.js`). So `messages.upsert` events for offline messages can arrive after the flag.
- That queue stops when the socket closes (`isWsOpen` in `offline-node-processor.js`). Baileys sends the delivery receipt for a message before it emits the message event (`lib/Socket/messages-recv.js`). **Inferred:** a message whose receipt went out but whose event was still buffered when the socket closed is lost, because WhatsApp will not send it again. Closing on the flag alone risks this.
- With `shouldSyncHistoryMessage` returning false, Baileys goes online right after the flag and does not wait for history (`lib/Socket/chats.js`). With history on, a first connection waits up to 20 s for a history notification, and history chunks can keep arriving for minutes (`HISTORY_SYNC_PAUSED_TIMEOUT_MS` is 120 s in `lib/Defaults/index.js`).

The proposed rule (**guessed** numbers, measured in the live checks below): a sync is done when the flag has arrived and then no message, receipt, or notification event has arrived for a quiet period of 2 s. A hard deadline of 60 s ends it anyway. A sync that hits the deadline without the flag records `partial`, keeps `last_success_at` unchanged, and leaves the rest to the next run. wacli's `sync --once` uses a 30-second idle exit with no flag at all, so 2 s after the flag is the aggressive end of the range. PR 5 needs a longer rule for the first sync after pairing with history on.

**Overlaps and failures.**

- Alarm during a running sync: join it, then re-arm for the next interval.
- `sync` during a running sync: join it (decision 8).
- `sync` during a pairing: fail with `conflict`. The pairing owns the connection.
- Unpaired account: `sync` fails with `conflict`, records `skipped`, and never connects. The alarm is not armed.
- Revoked session (a `loggedOut` close during a sync): the session moves to `revoked` as today, the sync records `failed`, and the alarm is cleared. Nothing reconnects until a new pairing.
- Deploy or eviction halfway: the run dies with no hook. Message writes are upserts keyed by message id, so the next run converges for everything WhatsApp sends again. The lost-message window above is the one exception.
- Repeated failures: after each failed run the next alarm waits `interval × 2^consecutive_failures`, capped at 6 hours (**proposal**). A success resets the count. The alarm handler catches every error, records it, and sets the next alarm itself, so the platform's six automatic retries never fire. A broken account then costs at most about 4 connections a day once the backoff reaches its cap.
- One alarm per object (**documented**, `research/cloudflare-limits.md` section 2). The sync owns it. Later scheduled work, such as media backfill, must share it through stored due times rather than call `setAlarm()` on its own.

**Live commands (PR 7, PR 10, PR 11).** Commands declare whether they need a socket, so `Account.execute` connects once before running them.

- A live command reuses the connection of a running sync. It does not wait for the drain to finish.
- Without one, it connects, and the connection drains the offline queue like a sync. That drain counts as a sync: it writes what arrives and updates `sync_state`.
- After the last live command, the connection lingers, then closes. Proposal: linger until the drain rule is met, and at least 2 s after a send, which is wacli's `--post-send-wait` default for answering retry receipts. A later retry request is answered at the next connection from the stored send (**inferred**).
- `auth.status { connect: true }` becomes a sync that reports whether it connected. It no longer holds the socket for 30 s.

- [ ] Unit: against the fake socket in `test/fake-whatsapp.ts`. The done rule: flag then quiet ends the sync, events after the flag extend it, no flag hits the deadline as `partial`. Two concurrent `sync` calls open one socket and return the same summary. An alarm during a sync joins it. `sync` during pairing and on an unpaired account fails without connecting. A revoked close clears the alarm. A stale `running_since` at startup records `interrupted`. The backoff sequence and its cap, and that a success resets it. The alarm handler never throws. A send during a sync reuses its socket, and a send without one connects once and lingers.
- [ ] Live: pair a secondary number (decision 4). Quiet gap: sync, wait one interval with nothing sent, sync. Busy gap: send 50 messages to the account from a second phone while it is offline, then sync. Pass: `sync` reports 50 received, counted from Baileys' `messages.upsert` events, with ids that match what the phone sent.
- [ ] Live: 24-hour schedule soak at the default interval, with one deploy in the middle and a message sent to the account during the deploy. Pass: every alarm in the 24 hours ran and is in the logs, every sync but the one cut by the deploy recorded `ok`, and the next sync after the deploy counts the message sent during it. **If WhatsApp does not deliver everything queued, stop.**
- [ ] Live: leave the account unsynced for the longest gap you can wait for (at least 24 hours), with messages sent during it. Pass: the next sync counts all of them. This is the only evidence for the largest safe interval.
- Note: this pull request counts messages but does not store them. PR 5 writes them. Until PR 5 lands, every sync takes WhatsApp's queue and drops it, so run these checks only on a number whose messages you do not need. PR 5 repeats the busy-gap check against the store.
- [ ] Perf: metric is the duration of one sync from the logs, after a quiet gap and after the 50-message gap, and billed GB-s per day for the account from the dashboard. Baseline: 3.8 GB-s for the 30-second probe in PR 2. Pass: a quiet-gap sync under 10 s (1.25 GB-s), and billed duration per day under 1,000 GB-s at a 15-minute interval, which leaves room for at least 13 accounts on the Free plan. Record both numbers here, and correct [Cost of the sync](#cost-of-the-sync) with them.
- Note: when the store is wired into the `Account`, the auth tables should join the store's schema step, and `sync_state` should join it too.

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
- [ ] Files: `src/ingest/*.ts`.
- [ ] Change: Baileys events to store writes for messages, receipts, edits, reactions, revokes, chats, contacts, groups, polls, calls, and bounded history sync. Writes happen inside the sync that received the events, and the sync summary reports `rowsWritten` and `newest_message_at`. Turn history sync on (`shouldSyncHistoryMessage` in `src/wa/socket-options.ts`), and give the first sync after pairing its own done rule, since history can keep arriving for minutes (PR 3).
- [ ] Result: messages you receive on the phone appear in `messages list` after the next sync.
- [ ] Unit: recorded Baileys event payloads in, expected rows out, for each event type wacli handles. The same event written twice leaves one row, so a sync cut by a deploy converges on the next run.
- [ ] Live: pair, receive a text, an image, an edit, a reaction, and a revoke, then sync. Pass: each shows the same fields as Go wacli run against the same account.
- [ ] Live: repeat PR 3's busy-gap check. Pass: all 50 messages are in the store after one sync.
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

- [ ] Depends on: PR 5. Review-gated.
- [ ] Files: `src/send/*.ts`, `src/commands/send.ts`, `src/commands/messages-write.ts`.
- [ ] Change: the send slot, intent ledger, retry rule, warm-up, spacing, and the text, reaction, location, contact, poll, select, edit, revoke, delete, and forward builders. Sends connect on demand through PR 3's live-command path. A send that connects also drains and stores the offline queue.
- [ ] Result: a sent text arrives and appears in the store after WhatsApp accepts it.
- [ ] Unit: port wacli's send tests, including `retry_uncertainty_test.go` and `send_queue_deadline_test.go`. A simulated disconnect after dispatch must not resend.
- [ ] Live: send each message type to a second phone you own, once with no sync running and once during a sync. Pass: each arrives once.
- [ ] Perf: none. Record `skip: human-paced`. The logs from PR 2c record how long each send held the connection.

### PR 8: media

- [ ] Depends on: PR 5.
- [ ] Files: `src/media/*.ts`, `src/commands/media.ts`, `src/commands/send-media.ts`, R2 binding in `wrangler.jsonc`.
- [ ] Change: streaming download to R2, the phone re-upload retry flow, backfill through a Queue, and upload for file, sticker, status, and voice. Download and backfill fetch from the CDN with the stored direct path and media key and never connect to WhatsApp. Retry and upload are live commands.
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
- [ ] Change: group administration, chat state, contact save, channels, presence, and profile commands. Close or document each Baileys gap listed above. Each is a live command that connects on demand (PR 3). `presence.subscribe` returns what arrives within its `wait`, and nothing after the connection closes. Typing indicators last only while the connection lingers.
- [ ] Result: each command changes what the phone shows.
- [ ] Unit: parameter validation and store updates for each command.
- [ ] Live: one scripted pass over a test group: create, rename, add, promote, set picture, leave. Pass: the phone shows each change.
- [ ] Perf: none. Record `skip: human-paced`.

### PR 11: history and upkeep

- [ ] Depends on: PR 5.
- [ ] Files: `src/history/*.ts`, `src/commands/history.ts`, `store.ts`, `doctor.ts`.
- [ ] Change: on-demand backfill with wacli's limits (50 per request, 100 requests, LID-then-phone retry), storage caps, cleanup, stats, and a `doctor` that reports the stored sync state, the next alarm, and FTS state. Backfill is a live command that holds one connection for the whole run. wacli waits up to 60 s per request, so 100 requests can hold the object for up to 100 minutes of billed duration. Cap requests per call, and log the duration.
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
- Whether closing the socket after the drain rule ever loses a message. Baileys acknowledges a message before it emits the event (**read from source**), so a close in that window loses it. The quiet period makes the window small, not empty.
- Whether alarms run on the Free plan. The documentation does not say (decision 7).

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
