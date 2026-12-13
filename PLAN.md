# Plan: port wacli to JavaScript on Cloudflare Workers

Status: plan only. Nothing here is implemented except the throwaway spikes in `spikes/workerd-baileys/`.
Written 2026-12-13 against `openclaw/wacli` at commit `78c5713a` and Cloudflare docs fetched the same day.

## What this plan delivers

A WhatsApp client that runs entirely on Cloudflare and keeps wacli's behavior: pair a device, hold the connection, store messages in SQLite with full-text search, send messages, and fetch media.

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
- Whether the socket survives past the 15-minute window with an alarm heartbeat (PR 3).
- Whether a first history sync fits in 128 MB (PR 5).
- Whether the Go binary compiled to WASM is a contender. Go is not installed on this machine, so I did not measure it.

To rerun the spikes, see [Rerun the spikes](#rerun-the-spikes).

## Facts about wacli that shape the port

The full inventories are in `research/cmd-inventory.md` and `research/wa-layer-inventory.md`.

- wacli has 116 runnable commands. It uses about 70 `whatsmeow` client methods and handles about 50 event types.
- State lives in two SQLite files: `wacli.db` (messages, chats, contacts, groups, FTS5) and `session.db` (the `whatsmeow` device, Signal sessions, and app-state keys).
- `sync --follow` is the only long-lived process. It holds a file lock and serves other commands over a Unix socket. Only 30 of the live commands can delegate to it. The rest fail with "store locked" while sync runs.
- The send path protects the account. wacli records a send intent before dispatch, retries once and only for errors raised before transmission, and reports "may still have gone through" for ambiguous outcomes. It warms up the recipient with `IsOnWhatsApp` and `GetUserInfo` first.
- Reconnect backoff doubles from 2 s to 30 s. On-demand history requests ask for 50 messages each, up to 100 requests.
- Webhooks are best effort: a queue of 512, no retries, and an optional `X-Wacli-Signature` HMAC header.

## Options compared

| | JavaScript port in a Durable Object | Go binary in Cloudflare Containers |
|---|---|---|
| Protocol library | Baileys 7 release candidate. One maintainer group. Broke on a stale version number during the spike. | `whatsmeow`. More widely deployed. |
| Code to write | Most of wacli's 42,000 lines, rewritten. | A small HTTP adapter. |
| Session key durability | Each write is a synchronous SQLite transaction in the Durable Object. | **Documented:** container disk is wiped on sleep. Snapshots leave a window where Signal keys roll back. |
| Always-on cost | **Documented:** about 324,000 GB-s a month, inside the 400,000 GB-s included in the $5 plan. | About $1.70 to $6.90 a month on top of the $5 plan, by the research agent's arithmetic. |
| Commands while connected | All of them. One object owns the socket and the database. | Only the 30 that delegate. |
| Platform fit | Native: SQLite, alarms, R2, Queues. | Runs beside the platform. Container stops when its Durable Object goes inactive, with a 6-hour cap on the inactivity timeout. |

My recommendation is the JavaScript port, with a narrower first scope than "all 116 commands". The handshake spike removes the main reason to avoid the port, and the Durable Object solves the session durability problem that the Container option leaves open. The cost is real: you rebuild behavior that wacli's 55,000 lines of tests currently guard, on a release-candidate library. PR 1 and PR 3 are cheap exits. If either fails, stop and take the Container path.

## Target architecture

	client (CLI, MCP, or curl)
	        |  HTTPS, Cloudflare Access service token
	        v
	Worker "gateway"  ── routes /v1/accounts/:account/* ──┐
	                                                       v
	                              Durable Object "Account" (one per WhatsApp account)
	                              ├─ Baileys socket ── outbound WebSocket ──> web.whatsapp.com
	                              ├─ SQLite: auth state, wacli schema, FTS5, send intents
	                              ├─ alarm: heartbeat and reconnect every 5 minutes
	                              └─ inbound WebSockets (hibernatable): event stream to clients
	                                     |                         |
	                                     v                         v
	                              R2 bucket: media          Queue: webhook delivery, media jobs

### One Durable Object per account

The object is the single writer for one WhatsApp account. It replaces three wacli mechanisms at once: the file lock, the Unix socket, and the mutex-based write sequencer. JavaScript in a Durable Object runs one event at a time and SQLite calls are synchronous, so ordering comes from the runtime.

Use Durable Object SQLite, not D1. The socket and the database must commit together. Both cap at 10 GB. Durable Object storage costs $0.20 per GB-month against $0.75 for D1, rows can be 8 MB against 2 MB, and D1 cannot re-import an FTS5 export (all **documented**).

### Connection lifecycle

1. The object stores a desired state row: `connected = 1` after pairing or `POST /sync/start`.
2. `ensureConnected()` is idempotent. If the socket is open, it returns. Otherwise it fetches the current WhatsApp Web version, connects, and applies wacli's backoff of 2 s doubling to 30 s.
3. An alarm fires every 5 minutes. It calls `ensureConnected()`, checks the last keepalive, and re-arms itself. **Documented:** an outbound WebSocket keeps the object in memory for at most 15 minutes per I/O operation, and alarms retry automatically.
4. Deploys, runtime updates, and placement moves drop the socket with no shutdown hook (**documented**). The next alarm reconnects in the new instance. WhatsApp delivers messages queued while offline (**inferred**, checked in PR 3).

Set `limits.cpu_ms` to 300000 for the object. The default is 30 s per event.

### Storage

- **Auth state.** Two tables: `auth_creds` (one row) and `signal_keys(type, id, value)`. They implement Baileys' `AuthenticationState`. Every key write commits before the object acknowledges the frame that caused it.
- **Message store.** wacli's `schema.sql` and migrations, unchanged. Keeping the schema lets wacli's own queries serve as the test oracle.
- **Size.** **Measured:** 100,000 synthetic 12-token messages take 57 MB including the FTS index. Real messages differ, so measure again in PR 5.
- **Limits to design for.** **Documented:** 100 bound parameters per statement, 100 KB per statement, and LIKE patterns of at most 50 bytes. Batch `IN (...)` lists, and do not rely on wacli's LIKE fallback search.

### Sending

One serialized send slot inside the object, as in wacli's daemon. Port these rules exactly, with their tests:

- Write the send intent before dispatch. Abort if the write fails.
- Retry once, and only for errors raised before transmission.
- Report an ambiguous outcome as ambiguous. Never resend.
- Warm up the recipient before the first send.
- Keep `--send-spacing` as a per-account setting.

### Media

Stream from WhatsApp's CDN through `node:crypto` into R2 with `FixedLengthStream`, since R2 needs a known length (**documented**). The message row already stores `file_length`. Serve downloads through the gateway, not through public bucket URLs.

Uploads are the open part. Baileys writes the encrypted file to a temp path with `fs`. The port needs its own encryptor that streams from the request body. Cap upload size in the first version.

### Events out

- **Webhooks.** Send through a Queue with retries and a dead-letter queue. Keep wacli's payload and `X-Wacli-Signature` header so existing receivers work. Queue messages cap at 128 KB (**documented**), which fits wacli's payloads.
- **Event stream.** `GET /v1/accounts/:account/events` upgrades to a WebSocket. Inbound WebSockets hibernate, so idle listeners cost nothing. The stream replaces `sync` NDJSON output and `messages wait`.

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
| `sync`, `sync health` | 2 | socket events, `query` ping | Durable Object, alarm | 3 |
| `messages` read: list, search, starred, show, context, pages, changes, edits, wait | 9 | none, local store | SQLite, FTS5, event stream | 4, 9 |
| `chats`, `contacts`, `groups`, `calls`, `labels`, `poll` local reads | about 20 | none, local store | SQLite | 4 |
| `send` text, react, location, contact, poll, select; `poll vote` | 7 | `sendMessage` | send slot in the object | 7 |
| `messages` delete, revoke, edit, forward, purge | 5 | `sendMessage`, `chatModify` | send slot | 7 |
| `send` file, sticker, status, voice | 4 | `sendMessage` with media | R2, streaming | 8 |
| `media` download, backfill, retry | 3 | `downloadContentFromMessage`, `updateMediaMessage` | R2, Queue | 8 |
| `chats` archive, pin, mute, read, unread; `contacts save` | 9 | `chatModify`, `readMessages`, `addOrEditContact` | object | 10 |
| `groups` admin, participants, invites, community | about 24 | `group*`, `community*` | object | 10 |
| `channels` | 4 | `newsletter*` | object | 10 |
| `presence`, `profile` | 10 | `presenceSubscribe`, `sendPresenceUpdate`, `updateProfile*`, `fetchStatus`, `getBusinessProfile` | object | 10 |
| `history` coverage, backfill | 3 | `fetchMessageHistory` | object, alarm | 11 |
| `store` cleanup, stats; `chats cleanup`; `groups prune`; `doctor` | 5 | none | SQLite | 11 |
| `accounts` | 5 | none | one object per account, registry in the gateway | 12 |
| `version`, `docs` | 2 | none | gateway | 1 |

## What changes or does not port

- **Existing sessions.** A `whatsmeow` `session.db` cannot become Baileys auth state. You pair again.
- **`contacts import-system`.** The macOS Contacts path runs Swift. Keep only the JSON and NDJSON import.
- **`send voice`.** wacli calls `ffprobe` and `ffmpeg` for duration and waveform. The port accepts a ready Opus file and takes duration as a parameter.
- **Image resize** for group and profile pictures. wacli resizes locally. The port needs a WASM resizer or the Images binding. Decide in PR 10 by trying both.
- **Terminal features.** The QR code, the recipient picker, and y/N prompts become API responses. The QR comes back as a string to render client-side.
- **Link-preview SSRF guard.** wacli checks the resolved IP. Worker `fetch` cannot see it. Use hostname checks. Workers cannot reach your private network, so the exposure is smaller.
- **Baileys gaps found by search.** No handler for `secretEncryptedMessage` (encrypted edits). No call to list subscribed channels. No equivalent of wacli's app-state recovery hooks or keepalive telemetry. Call events are coarser. Each needs a raw query, a Baileys patch, or a documented drop.
- **License.** Baileys is MIT, but it bundles `libsignal`, which is GPL-3.0. Private use is unaffected. Publishing the port is a different question.

## Decisions for you

No experiment settles these. Each has the default I would pick.

1. **Interface.** What replaces the CLI: an HTTP API only, an HTTP API with a thin `wacli`-compatible CLI, or an MCP server for agents. Default: HTTP API first, MCP second, CLI last.
2. **Scope.** All 116 commands, or a core of auth, sync, read, search, send, and media. Default: the core, PRs 1 to 9, then decide.
3. **Accounts.** One account or several. Default: build for several, since one object per account makes it free, and run one.
4. **Ban risk.** This is an unofficial client connecting from shared datacenter IPs. Default: pair a secondary number until PR 3 passes its soak.
5. **Language.** You asked for JavaScript. Default: TypeScript, which compiles to JavaScript and matches Baileys' types. Say so if you want plain JavaScript.
6. **Old data.** Whether to import an existing `wacli.db`. Default: no. Add it later as a SQL-dump upload if you want it.

## Pull requests in landing order

	PR 1 scaffold ─┬─> PR 2 session ──> PR 3 supervisor ─┬─> PR 5 ingest ─┬─> PR 7 send ──> PR 10 live admin
	               │                                     │                ├─> PR 8 media
	               └─> PR 4 store ───────────────────────┘                ├─> PR 9 events out
	                        └─> PR 6 read API ──> PR 12 clients           └─> PR 11 history, upkeep

- PR 4 depends only on PR 1 and can run in parallel with PRs 2 and 3.
- PR 6 depends only on PR 4 and can run in parallel with PR 5, on fixtures.
- PRs 7, 8, 9, and 11 are independent of each other after PR 5.
- Review-gated before merge: PR 2 (pairing flow), PR 7 (anything that sends), PR 12 (client interface).

Every live check runs against a deployed Worker, driven with `curl`. Every perf check records its baseline first.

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

### PR 3: connection supervisor

- [ ] Depends on: PR 2.
- [ ] Files: `src/wa/supervisor.ts`, `src/account.ts`.
- [ ] Change: desired-state row, idempotent `ensureConnected()`, 5-minute alarm, backoff of 2 s to 30 s, version fetch with cached fallback.
- [ ] Result: the account stays connected with no client attached.
- [ ] Unit: the backoff sequence, and `ensureConnected()` called twice opens one socket.
- [ ] Live: 24-hour soak with one deploy in the middle. Pass: the socket is open at every alarm except the one after the deploy, and a message sent to the account during the deploy gap arrives after reconnect. **If the socket cannot stay up, stop.**
- [ ] Perf: metric is billed duration in GB-s per day from the dashboard. Expected about 10,800 for one object at 128 MB. Fails above 13,000, which would exceed the included 400,000 a month.
- Note: every open now stays up for the 30-second settle, which keeps the object billed for it: about 3.8 GB-s per `auth.status` probe at 128 MB. Baileys emits a `connection.update` with `receivedPendingNotifications: true` once the offline backlog is delivered, so the supervisor should end the settle on that update and keep the timer only as a cap.
- Note: commands should declare whether they need a live socket, so `Account.execute` connects once before running them. When the store is wired into the `Account`, the auth tables should join the store's schema step.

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
- [ ] Change: Baileys events to store writes for messages, receipts, edits, reactions, revokes, chats, contacts, groups, polls, calls, and bounded history sync.
- [ ] Result: messages you receive on the phone appear in `messages list`.
- [ ] Unit: recorded Baileys event payloads in, expected rows out, for each event type wacli handles.
- [ ] Live: pair, receive a text, an image, an edit, a reaction, and a revoke. Pass: each shows the same fields as Go wacli run against the same account.
- [ ] Perf: metric is peak memory and CPU time during the first history sync, from the object's logs. Fails above 100 MB or 60 s of CPU in one event. If it fails, turn off full history and rely on PR 11.

### PR 6: read API

- [ ] Depends on: PR 4.
- [ ] Files: `src/commands/registry.ts`, `src/commands/messages.ts`, `chats.ts`, `contacts.ts`, `groups.ts`, `calls.ts`, `labels.ts`, `poll.ts`.
- [ ] Change: the command registry and every local-read command.
- [ ] Result: `POST /v1/accounts/default/commands/messages.search` returns wacli's JSON.
- [ ] Unit: the PR 4 golden fixtures, through the HTTP route.
- [ ] Live: the same calls against the deployed Worker behind Access. Pass: a request without the service token gets 403.
- [ ] Perf: p50 of `messages.list` under 50 ms at 100,000 messages.

### PR 7: send

- [ ] Depends on: PR 5. Review-gated. Carries the second layer of read-only mode from PR 2c.
- [ ] The first `outbound` command adds the HTTP-level test of the 403 in read-only mode. Until then no production command can reach it through the gateway; `HTTP_STATUS` maps every failure code by type.
- [ ] Files: `src/send/*.ts`, `src/commands/send.ts`, `src/commands/messages-write.ts`.
- [ ] Change: the send slot, intent ledger, retry rule, warm-up, spacing, and the text, reaction, location, contact, poll, select, edit, revoke, delete, and forward builders.
- [ ] Result: a sent text arrives and appears in the store after WhatsApp accepts it.
- [ ] Unit: port wacli's send tests, including `retry_uncertainty_test.go` and `send_queue_deadline_test.go`. A simulated disconnect after dispatch must not resend.
- [ ] Live: send each message type to a second phone you own. Pass: each arrives once.
- [ ] Perf: none. Record `skip: human-paced`.

### PR 8: media

- [ ] Depends on: PR 5.
- [ ] Files: `src/media/*.ts`, `src/commands/media.ts`, `src/commands/send-media.ts`, R2 binding in `wrangler.jsonc`.
- [ ] Change: streaming download to R2, the phone re-upload retry flow, backfill through a Queue, and upload for file, sticker, status, and voice.
- [ ] Result: `media.download` returns the same bytes the phone shows.
- [ ] Unit: decrypt a recorded encrypted blob and match its `file_sha256`. Reject a blob with a bad MAC.
- [ ] Live: download a 50 MB video. Pass: SHA-256 matches the message row.
- [ ] Perf: metric is peak memory during that download. Fails above 64 MB, which would mean the stream buffers.

### PR 9: events out

- [ ] Depends on: PR 5.
- [ ] Files: `src/events/*.ts`, Queue binding and consumer.
- [ ] Change: webhook delivery through a Queue with wacli's payload and signature, the hibernatable event stream, and `messages.wait`.
- [ ] Result: a received message reaches a webhook receiver and an open event stream.
- [ ] Unit: the signature matches wacli's for the same body and secret. History-sync messages produce no webhook.
- [ ] Live: point the webhook at a receiver that fails twice. Pass: the third delivery succeeds and carries the same event id.
- [ ] Perf: an idle event stream adds no billed duration over one hour.

### PR 10: live account commands

- [ ] Depends on: PR 7.
- [ ] Files: `src/commands/groups-admin.ts`, `chats-state.ts`, `contacts-save.ts`, `channels.ts`, `presence.ts`, `profile.ts`.
- [ ] Change: group administration, chat state, contact save, channels, presence, and profile commands. Close or document each Baileys gap listed above.
- [ ] Result: each command changes what the phone shows.
- [ ] Unit: parameter validation and store updates for each command.
- [ ] Live: one scripted pass over a test group: create, rename, add, promote, set picture, leave. Pass: the phone shows each change.
- [ ] Perf: none. Record `skip: human-paced`.

### PR 11: history and upkeep

- [ ] Depends on: PR 5.
- [ ] Files: `src/history/*.ts`, `src/commands/history.ts`, `store.ts`, `doctor.ts`.
- [ ] Change: on-demand backfill with wacli's limits (50 per request, 100 requests, LID-then-phone retry), storage caps, cleanup, stats, and a `doctor` that reports connection, alarm, and FTS state.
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
