# Plan: a WhatsApp service on Cloudflare's Free plan

Written 2026-12-13. Baileys `7.0.0-rc14` from npm, Cloudflare documentation fetched the same day.

## What this service is

One Cloudflare Worker and one Durable Object per WhatsApp account. The object links to WhatsApp as a companion device through Baileys, syncs on a schedule and on demand, stores chats, messages and contacts in its own SQLite database, and answers REST calls from that database. It sends only when the deploy is in read-and-send mode. Everything runs on Cloudflare's Free plan.

The project began as a port of the Go CLI wacli. It is not one any more. wacli is no longer the reference, and nothing here aims to match its commands, schema or output.

## At a glance

**What exists** (built, merged, deployed by Workers Builds):

- A Worker with bearer authentication, `GET /v1/version`, `GET /internal/handshake`, and one RPC route, `POST /v1/accounts/:account/commands/:name`, for the three auth commands.
- The `Account` Durable Object: Baileys auth state in SQLite, QR and phone-code pairing, logout, the revoked-session marker.
- A server-rendered pairing page at `/ui`.
- Service mode, `read-only` or `read-send`, as a deploy variable, checked inside every command.
- One structured log line per command, connection attempt and pairing.
- CI with typecheck, lint, tests and a 100% coverage gate. Workers Builds deploys `main` and builds a Preview per pull request.
- A partial port of wacli's store under `src/store/`, wired to nothing. PR 3 removes it.

Live on production, on the Free plan, 2026-12-13 (**measured**): 10 of 10 handshake canaries passed (PR 1); a QR pairing start (`auth.start`) took about 1.4 s and returned a QR; smoke tests of the pairing page and the API passed; structured log lines appeared in `wrangler tail`. Nobody has paired a phone yet.

Nothing is stored, synced or sent yet. **Inferred:** any connection made today (a pairing, or `auth.status` with `connect: true`) receives what WhatsApp queued, sends delivery receipts for it, and keeps none of it, because nothing listens for messages. Do not connect an account whose messages you need until PR 7 lands.

**What comes next**, in landing order:

1. PR 3: remove the wacli port.
2. PR 3b: replace custom code with Baileys' where possible.
3. PR 4: REST routes, with the auth commands moved onto them and the RPC route removed.
4. PR 5: the lean store.
5. PR 6: ingest, which maps Baileys events to rows.
6. PR 7: scheduled and on-demand sync, which writes through ingest from its first run.
7. PR 8: the read endpoints.
8. PR 9: send.
9. PR 10: media on demand.

**What is yours to decide**: the endpoint list, the sync interval, what `sync` returns, history depth on first pairing, whether to keep the raw message payload, the daily write budget per account, and events out. Each has a default an agent builds if you do not answer. See [Decisions for you](#decisions-for-you).

## How claims are labelled

- **Measured**: someone ran it. Local runs used `workerd` on one Mac on 2026-12-13, single runs, so treat them as order of magnitude. Live results name their date and say whether they ran on the Free plan.
- **Documented**: Cloudflare's or WhatsApp's own pages say so. Cloudflare sources are in `research/cloudflare-limits.md` or linked where cited.
- **Read from source**: the installed code says so, read but not run. Baileys claims refer to `node_modules/baileys/lib` at `7.0.0-rc14`. Line numbers are approximate.
- **Inferred**: reasoned from labelled facts. Not stated by a source and not run.
- **Unverified**: an open question. The text says what settles it.
- **Guessed**: a number picked without evidence, to be replaced by a measurement.
- **Proposal**: a design choice the owner has not made. Each one is the default to build, and [Decisions for you](#decisions-for-you) lists it.

## What the owner decided

All on 2026-12-13, quoted exactly.

1. **Scheduled sync, no always-open socket.** "can we remove the always connected and just sync whatsapp every x minutes and then just read from the sql object?"; "we can have a sync command that trigger it on demand when we want fresh messages"; "yes, the plan is to have it in addition to the scheduled task that syncs".
2. **Logs for monitoring.** "make sure you add logs so it will be easy to monitor production for errors and for timings".
3. **Service mode.** "I want also to be able to configure the service to be read only or read and send mode".
4. **Free plan only.** "make sure we are able to run everything on the free tier. if we can't let me know why".
5. **Baileys and REST.** "can I just use baileyes instead of porting the go version?", then "change the plan to use baileyes from npm and export rest apis for the commands".
6. **The account is on the Free plan today.** Asked "Is your Cloudflare account on the free Workers plan today?", the owner answered "Yes, free plan". So every live result below ran on the Free plan.
7. **Baileys before custom code.** "replace any custom code we wrote with the baileys implementation if possible". Before writing a helper, check whether Baileys exports it. Custom code stays only where Baileys has nothing equivalent, or where its implementation cannot run on Cloudflare's runtime, and the reason is written next to the code. PR 3b applies the rule to the code that exists.

Baileys 7 ships no message store: `makeInMemoryStore` appears nowhere in `node_modules/baileys/lib` (**read from source**). That is why the store below is this project's own. Its `useMultiFileAuthState` writes files with `fs/promises` (`Utils/use-multi-file-auth-state.js` line 2), which a Durable Object cannot use, so `AuthStore` stays ours as well.

## Architecture

	client (curl, script, agent)
	        |  HTTPS, Authorization: Bearer <API_TOKEN>
	        v
	Worker "gateway": /v1/accounts/:account/*  ->  route table  ->  command name + raw parameters
	        |                                                          (and /ui, the pairing page)
	        v
	Durable Object "Account", one per WhatsApp account
	  ├─ execute(command, params): service-mode check, validation, one log line
	  ├─ SQLite: Baileys auth state, the store, its FTS5 index, sync_state
	  ├─ alarm: the scheduled sync every SYNC_INTERVAL_MINUTES
	  └─ Baileys socket, open only during a sync or a command that needs WhatsApp
	        └─ outbound WebSocket -> web.whatsapp.com;  media fetches -> WhatsApp's CDN

- **One writer per account.** JavaScript in a Durable Object runs one event at a time and SQLite calls are synchronous, so the socket's writes and the store's writes commit in order without locks.
- **Durable Object SQLite, not D1.** The auth state and the store must commit together, and the object already owns both.
- **Commands are the internal unit.** A REST route maps onto a command. Validation, the service-mode check and the log line live in the command path (`defineCommand` in `src/commands/define.ts`, `Account.execute` in `src/account.ts`), so every caller gets them: the REST routes, the pairing page and the alarm.
- **Reads never connect.** Commands with effect `read` or `local` answer from SQLite. A command that needs WhatsApp asks the session for a connection (see [Sync](#sync)).
- **Why not Go in a container.** Cloudflare Containers are not available on the Free plan (**documented**, pricing pages in `research/cloudflare-limits.md`).

## What the spikes settled

Local `workerd`, 2026-12-13, in `spikes/workerd-baileys/` unless named.

| Question | Result | Consequence |
|---|---|---|
| Does Baileys run in `workerd`? | **Measured:** it bundles, then throws `ws does not work in the browser`. A 50-line `ws` shim over `fetch` with `Upgrade: websocket` fixes it. | `ws` is aliased to `src/wa/ws-shim.ts`. |
| Does a Durable Object complete WhatsApp's handshake? | **Measured:** a pairing ref arrives 470 to 690 ms after connect, 3 of 3 locally. Live on production, on the Free plan: 10 of 10 (PR 1). | Baileys in a Durable Object is the design. |
| Does Baileys 7's Rust WASM load? | **Measured:** yes, once `scripts/extract-wasm.mjs` turns the base64 into a static `.wasm` import. | Built in. |
| Is Baileys' built-in WhatsApp version current? | **Measured:** no, WhatsApp answers 405. `fetchLatestWaWebVersion()` fixes it. | `src/wa/socket-options.ts` fetches and caches it. |
| Is FTS5 fast enough? | **Measured:** on 100,000 messages, a search with a chat filter took 0.6 to 1.8 s when SQLite walked the chat index first, and 2 to 8 ms when forced to start from the FTS index (`+m.chat_id`). | Every search starts from the FTS index. |
| Does media decryption need a library? | **Measured:** streaming `aes-256-cbc` plus HMAC through `node:crypto` decrypts 100 MiB in 85 ms of CPU. | Use `node:crypto` streams. |
| Does the bundle fit? | **Measured:** 6.25 MiB against a 64 MiB limit. Startup 36 ms at deploy against 1 s. | No bundle work. |

## Free tier budget

Every limit applies to the whole Cloudflare account, so all WhatsApp accounts on the deploy share it. Daily allowances reset at 00:00 UTC. Each figure was read on 2026-12-13 from the linked page, which shows its modified date.

**What happens at a limit** (**documented**). Durable Objects: "If you exceed any one of the free tier limits, further operations on your Durable Objects may fail with an error." Worker requests: Error 1027 until midnight UTC. Worker CPU: Error 1102 for that request. Logs: ingestion stops until 00:00 UTC. **Inferred:** a sync that reaches the rows-written limit fails its writes, auth key writes included, so the service stops itself before the limit (see [The daily write budget](#the-daily-write-budget)).

| Limit (Free) | Figure | Source | What uses it | Expected use, one account | Headroom |
|---|---|---|---|---|---|
| Worker requests | 100,000 a day | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), modified 2026-11-25 | every API call and page load | API calls, plus at most 60 page loads per 3-minute pairing | large |
| Worker CPU per request | 10 ms, Error 1102 above it. `limits.cpu_ms` is Paid only | same | gateway routing, cookie HMAC, page rendering, QR SVG | QR page about 1 ms warm, 7 to 9 ms on a cold isolate (**measured** in Node, below) | thin on a cold isolate |
| Worker size | 64 MiB | same | the bundle | 6.25 MiB (**measured**) | 90% |
| Subrequests | 50 per request | same | WhatsApp socket, version fetch, CDN media fetch | a few per sync or download (**inferred**) | large |
| Environment variables | 64 per Worker, 5 KB each | same | `API_TOKEN`, `SERVICE_MODE`, `SYNC_INTERVAL_MINUTES`, `ROWS_BUDGET` | 4 | 60 |
| Durable Object classes | SQLite backend only on Free | [DO limits](https://developers.cloudflare.com/durable-objects/platform/limits/), modified 2026-11-13; [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), modified 2026-12-11 | `Account` | 1 class | fits |
| DO requests | 100,000 a day. Alarms, RPC and WebSocket messages count. Incoming WebSocket messages bill at 20:1 | DO pricing | alarms, gateway RPC, frames from WhatsApp | under 1,000 (**inferred**) | about 100 accounts |
| DO duration | 13,000 GB-s a day, billed at 128 MB | DO pricing | an open WhatsApp socket during a sync or command | 365 GB-s at a 15-minute interval, if a sync costs the 3.8 GB-s of the one measured connection | 35 accounts |
| DO CPU per event | 30 s on the limits table, with no plan column. The same page's FAQ says Durable Objects "have the same per invocation CPU limits as any Workers do", which on Free is 10 ms | DO limits | Noise, Signal decryption, protobuf, history chunks, media decryption, pairing-code key derivation | unmeasured | **unverified**, see [What stays unproven](#what-stays-unproven) |
| SQLite rows written | 100,000 a day. Each `setAlarm()` is one. Deletes count | DO pricing | messages, chats, contacts, Signal keys, `sync_state`, alarms | see below | **the binding limit** |
| SQLite rows read | 5,000,000 a day | DO pricing | lists and search | bounded by limits on every query | large if every query is bounded |
| SQLite storage | 5 GB for the account. Per object, the limits table says 10 GB and its FAQ says "1 GB on the Free plan". At the cap, writes fail with `SQLITE_FULL` | DO limits | the whole account database | unmeasured for the lean store | about 1 GB per object if the FAQ holds |
| Alarm wall time | 15 minutes per invocation, at-least-once, 6 retries | DO limits, [alarms](https://developers.cloudflare.com/durable-objects/api/alarms/), modified 2026-11-18 | the scheduled sync | under 60 s by the done rule | large |
| Alarms on Free | not stated on the alarms, limits or pricing pages | | the scheduled sync | | **unverified** |
| Workers Logs | 0.5 GB ingested a day, 7 days retention, 256 KB per log | [Observability pricing](https://developers.cloudflare.com/observability/pricing/), modified 2026-11-11 | invocation logs and `src/log.ts` lines | about 400 lines a day at about 1 KB (**guessed** size) | large |
| Workers Builds | 3,000 build minutes a month, 1 concurrent build | [Builds limits](https://developers.cloudflare.com/workers/ci-cd/builds/limits-and-pricing/), modified 2026-10-28 | `main` deploys and Previews | **guessed** 1 to 2 minutes a build | about 1,500 builds a month |
| Queues | 10,000 operations a day, about 3 per delivered message, 24-hour retention | [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/), modified 2026-10-30 | not used; events out if you ask for them | 0 | about 3,300 deliveries a day |
| R2 | needs "an R2 subscription" added through a "checkout flow" | [R2 get started](https://developers.cloudflare.com/r2/get-started/), modified 2026-11-12 | not used | | excluded |
| Cloudflare Access | Zero Trust onboarding requires "entering your payment details", even on its Free plan | [Zero Trust setup](https://developers.cloudflare.com/cloudflare-one/setup/), modified 2026-10-12 | not used | | excluded |
| Cron Triggers | 5 per account, 10 ms CPU per run on Free | Workers limits | not used; the fallback if alarms do not run | 0 | 5 |
| GitHub Actions, private repository | 2,000 standard Linux minutes a month | [GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions) | `.github/workflows/ci.yml` | about 2 billed minutes a run (**inferred** from 66 to 113 s runs) | about 1,000 runs a month |

**Rows written per stored message** (**measured** with `cursor.rowsWritten` in the Workers test pool, local `workerd`, 2026-12-13; scripts in `spikes/free-tier/`).

| Write | Counted rows |
|---|---|
| wacli's schema: a plain text message / from me / with a quoted reply and 2 mentions | 19 / 22 / 23 |
| wacli's schema: 100 plain messages in one transaction | 1,800 |
| A table with no index, one insert | 1 |
| Each secondary or unique index on that table | +1 |
| One external-content FTS5 insert | 1 |
| A chat `last_message_at` update | 1 |
| An upsert or update whose `WHERE` rejects it (nothing changed) | 0 |
| The lean message row (2 indexes) + its FTS5 entry | 4 |
| 100 lean messages + FTS5 entries + one chat update, in one transaction | 401 |

Not in the cursor's count: FTS5 shadow-table rows. One plain insert added 2 shadow rows, plus segment writes at commit. Whether billing counts them is **unverified**. Also not counted: the Signal session write for each decrypted message (**inferred** at least 1 row, in `signal_keys`), and the 812 pre-keys written at pairing (`INITIAL_PREKEY_COUNT`, Baileys `Defaults/index.js`). So a lean text message costs 4 counted rows and **inferred** 5 to 7 billed. A media message with no caption has no FTS5 entry and costs 3.

| Of 100,000 rows a day | Lean store, 5 to 7 a message |
|---|---|
| Messages a day, all accounts together | about 14,000 to 20,000 |
| Fixed cost per account a day at 15 minutes | about 200: 96 `setAlarm()` plus 96 `sync_state` writes (**inferred**) |
| First history sync of 5,000 messages (the proposed cap) | 25,000 to 35,000 |

**Gateway CPU** (**measured** in Node 22, a proxy for `workerd`, because a Worker's clock does not advance during CPU work). `qrSvg` on a 219-character QR text: 6.8 to 8.9 ms on its first call, 1.1 ms warm. The account page with a QR: 2.4 to 3.1 ms on its first call after that, 1.0 ms warm. Cookie HMAC: 0.02 ms. **Inferred:** a fresh isolate drawing the first QR spends 7 to 12 ms of the 10 ms. A failure costs one refresh, since the page reloads every 3 s.

**Verdict per feature.**

| Feature | Verdict | The number that breaks it, and the answer |
|---|---|---|
| Pairing and its page | Fits, with a risk | A cold isolate drawing the first QR takes 7 to 9 ms in Node against 10 ms. If the live p99 of `$workers.cpuTimeMs` on the QR page passes 8 ms, the `Account` renders the SVG once per QR text and stores the finished string, and the page only embeds it. Pairing writes about 1,000 rows. |
| Scheduled and on-demand sync | Fits, with two risks | Duration allows 35 accounts at the assumed 3.8 GB-s a sync. Alarms on Free are undocumented: the fallback is one Cron Trigger that calls `sync` on each account. If Durable Object CPU is 10 ms per event, a history chunk can fail, and `limits.cpu_ms` cannot be raised on Free. |
| Storing messages, lean store | Fits, with a risk | About 14,000 to 20,000 messages a day for all accounts together. The sync stops itself at the budget ([The daily write budget](#the-daily-write-budget)). |
| First history sync | Fits only bounded | 100,000 messages would take 5 to 7 days of the whole allowance. History is stored newest first up to a cap, and the rest is left to on-demand backfill. |
| Search | Fits, with a risk | 5 million rows read a day. Every search starts from the FTS index, carries a limit, and returns newest first rather than by relevance (see [Search](#search)). |
| Read endpoints | Fits | One Worker request and one Durable Object request a call. |
| Sending | Fits | Human-paced. Each send writes a few rows. |
| Media | Fits on demand only | No R2. Fetch from WhatsApp's CDN and stream the decrypted bytes on each request ([Media on demand](#media-on-demand)). |
| Events out | Out of scope | Queues fits about 3,300 deliveries a day if you ask for it. |
| API protection | Bearer token | Cloudflare Access needs payment details. |
| Logs, CI, bundle | Fit | See the table. |
| Several accounts | Fits, with a risk | All accounts share 100,000 rows and 5 GB. A few ordinary accounts, not 35. |

## The store

PR 5 builds it. It is designed from what Baileys delivers and what the REST endpoints answer, and from nothing else.

### Identity: phone numbers and LIDs

WhatsApp now names a person by a LID (`…@lid`) as well as by a phone-number JID (`…@s.whatsapp.net`). What Baileys 7 gives the service (**read from source**):

- A message key has `remoteJid`, plus `remoteJidAlt` for a one-to-one chat and `participantAlt` for a group sender, holding the other form (`Utils/decode-wa-message.js` about 180-187).
- A `Contact` has `id` (LID or phone JID, LID "preferred"), `lid` and `phoneNumber` (`Types/Contact.d.ts`).
- `lid-mapping.update` emits `{ lid, pn }` pairs. History chunks carry `lidPnMappings` (`Utils/history.js` about 42-67). Baileys stores its own copy in `signal_keys` under type `lid-mapping` (`Signal/lid-mapping.js` about 75). The store does not read Baileys' copy, because its format is internal.
- A group's `addressingMode` says whether it names members by LID or by phone (`Types/GroupMetadata.d.ts`).

**Proposal:** a person's chat is keyed by the LID when it is known and by the phone JID otherwise. `chats.jid` holds that key and `chats.alt_jid` holds the other form. When a mapping arrives for a chat keyed by phone, the row's `jid` becomes the LID and `alt_jid` the phone (one guarded update). When a mapping joins two existing chat rows, the phone-keyed row's messages move to the LID-keyed row and the empty row is deleted. A move costs about 3 rows per moved message (the row and its two indexes), and it happens at most once per person (**inferred**). Group, broadcast and newsletter chats keep their own JID and have no `alt_jid`.

### Tables

	chats
	  id               INTEGER PRIMARY KEY   -- exposed as "chat_<id>"
	  jid              TEXT NOT NULL UNIQUE  -- LID when known, else phone JID; group/newsletter JID otherwise
	  alt_jid          TEXT UNIQUE           -- the phone JID when jid is a LID
	  kind             TEXT NOT NULL         -- 'dm' | 'group' | 'newsletter' | 'broadcast'
	  name             TEXT                  -- group subject, or Chat.name; a DM's name comes from contacts
	  last_message_at  INTEGER               -- ms; updated once per chat per batch, never per message
	  unread_count     INTEGER
	  archived         INTEGER NOT NULL DEFAULT 0
	  pinned_at        INTEGER
	  muted_until      INTEGER
	  group_meta       TEXT                  -- JSON for groups: subject, description, owner, addressingMode,
	                                         -- participants [{ jid, altJid, admin }]; one row per group change
	  updated_at       INTEGER NOT NULL

	messages
	  id               INTEGER PRIMARY KEY   -- exposed as "msg_<id>"; the FTS5 rowid
	  chat_id          INTEGER NOT NULL      -- chats.id
	  wa_id            TEXT NOT NULL         -- key.id
	  from_me          INTEGER NOT NULL
	  sender_jid       TEXT                  -- key.participant in groups, LID preferred; null when from_me
	  ts               INTEGER NOT NULL      -- messageTimestamp, ms
	  kind             TEXT NOT NULL         -- text | image | video | audio | document | sticker | location | contact | poll | other
	  text             TEXT                  -- conversation, extendedTextMessage.text, or a caption
	  quoted_wa_id     TEXT                  -- contextInfo.stanzaId
	  media_mime       TEXT
	  media_size       INTEGER
	  media_name       TEXT
	  status           INTEGER               -- own messages: Baileys' WAMessageStatus
	  reactions        TEXT                  -- JSON { senderJid: emoji }
	  edited_at        INTEGER
	  revoked_at       INTEGER
	  source           TEXT NOT NULL         -- 'live' | 'history'
	  raw              BLOB                  -- proto.WebMessageInfo, encoded, thumbnails removed (proposal)
	  UNIQUE (chat_id, wa_id)
	INDEX messages_chat_ts ON messages (chat_id, ts)
	VIRTUAL TABLE messages_fts USING fts5(text, content='messages', content_rowid='id',
	                                      tokenize='unicode61 remove_diacritics 2')

	contacts
	  id               INTEGER PRIMARY KEY
	  lid              TEXT UNIQUE
	  pn               TEXT UNIQUE           -- phone JID
	  saved_name       TEXT                  -- Contact.name
	  push_name        TEXT                  -- Contact.notify
	  verified_name    TEXT
	  updated_at       INTEGER NOT NULL

	sync_state (one row)                     -- see Sync

The auth tables (`auth_creds`, `signal_keys`, `session_meta`) stay as `AuthStore` creates them, in the same database.

**Why two indexes on `messages`.** `UNIQUE (chat_id, wa_id)` dedupes a message that arrives twice, and finds the target of an edit, reaction, revoke or status update, which Baileys addresses by key only. `(chat_id, ts)` serves the newest-first page of a chat. Each index costs one row per insert (**measured**). Dropping either turns a cheap write into a chat-wide scan on the read side.

**Columns versus the raw payload.** Columns hold what an endpoint filters, sorts or lists. `raw` holds the whole message, for three reasons: media download needs the media key and direct path; a field nobody mapped can be read later; and WhatsApp does not send a message twice, so a column missed today cannot be refilled by syncing again. `raw` costs storage, not rows. Its size per message is unmeasured. **Proposal:** keep it, protobuf-encoded, with `jpegThumbnail` fields removed.

**Not stored.** Presence, calls, labels, the blocklist, per-member receipts in groups, poll votes, and status updates (`status@broadcast`). Status updates are skipped because they are numerous and no endpoint serves them (**proposal**). Each can be added later as its own change.

### Baileys exports the store uses

Each name below was found exported in `node_modules/baileys/lib` at `7.0.0-rc14`. The store and ingest call these and do not parse message or JID shapes themselves:

- JIDs: `jidNormalizedUser`, `jidDecode`, `areJidsSameUser`, and the predicates `isJidGroup`, `isLidUser`, `isPnUser`, `isJidBroadcast`, `isJidStatusBroadcast`, `isJidNewsletter` (`WABinary/jid-utils.d.ts`). `chats.kind` and the LID-or-phone choice come from these.
- Message content: `normalizeMessageContent` (unwraps ephemeral, view-once and similar wrappers), `extractMessageContent`, `getContentType` (`Utils/messages.d.ts`). `messages.kind`, `text` and the media columns come from these.
- Timestamps: `toNumber` (`Utils/generics.d.ts`) for `messageTimestamp`, which can be a `Long`.
- Own-message status: `getStatusFromReceiptType` (`Utils/generics.d.ts`).
- The raw payload: `proto.WebMessageInfo.encode` and `decode` from Baileys' re-exported `WAProto`.

### Lessons carried from the port

These cost real time and stay true for any SQL in a Durable Object (`AGENTS.md` keeps them):

- A statement binds at most 100 values. Build every `IN` list with `inList`, which binds one JSON array and reads it with `json_each`. PR 3 moves it out of `src/store/db.ts`. Tested with 5,000 values.
- A compound `SELECT` takes at most 5 terms.
- A JavaScript number binds as `REAL`. Give every expression column an alias.
- A query over several chats at once read 180,008 rows where one limited query per chat read 900. Measure rows read before merging queries.
- A default page size needs a test with more rows than the default.
- Start every search from the FTS index.

### The daily write budget

**Proposal.** One SQL wrapper, `Sql` in `src/db/sql.ts`, is the only caller of `ctx.storage.sql.exec` for `AuthStore`, the store and `sync_state`. It adds up `rowsWritten` from every cursor after the cursor is consumed, plus 2 for each FTS5 insert as an allowance for shadow rows until billing is checked. The day's total lives in memory during a run and in `sync_state` (`budget_day`, `budget_rows`) after it, written with the run's own `sync_state` update, so the count costs no extra row. A long run also writes it every 1,000 rows.

- `ROWS_BUDGET`, a deploy variable, is each account's share of the 100,000. Default 70,000 (**guessed**), which leaves 30,000 for what the count misses. With N accounts, set it to 70,000 / N.
- Before a sync connects, it checks the budget. With fewer than 2,000 rows left (**guessed** reserve), it does not connect. Connecting would receive messages and send their receipts, and then fail to store them. The run records `skipped`, fails with code `budget` (HTTP 429 with `Retry-After` to 00:00 UTC), and sets the next alarm to 00:05 UTC.
- During a run, history writes stop at half the budget. When the total reaches `ROWS_BUDGET`, the run closes the socket and ends with `ended: 'budget'`. Events Baileys already emitted are still written, which the reserve absorbs. Messages still in WhatsApp's queue have had no receipt and come at the next connection (**inferred**).
- The sync's log line carries `rowsWritten`, `budgetRows` and `budgetLimit`. A run ended by the budget logs at warning level.

## Ingest

PR 6 builds the mapping as pure functions from a Baileys event to row writes, tested with constructed events. Nothing in it opens a socket. Where an event comes from is **read from source** (`Utils/process-message.js`, `Socket/chats.js`).

| Event | Write |
|---|---|
| `messages.upsert` (`notify` or `append`) | One `messages` row per message, upserted on `(chat_id, wa_id)`, plus its FTS5 entry when it has text. The chat row is created or re-keyed from `remoteJid` and `remoteJidAlt`. `last_message_at` is set once per chat per batch. Protocol messages (edit, revoke, ephemeral settings) and reaction messages are not stored as rows: Baileys emits each again as `messages.update` or `messages.reaction` (`process-message.js` about 298, 364, 416), and those carry the change. |
| `messages.update` with `update.message.editedMessage` | `text` and `edited_at` on the target. The FTS5 entry is deleted and reinserted. |
| `messages.update` with `messageStubType` REVOKE | `revoked_at` set, `text` cleared, the FTS5 entry deleted. |
| `messages.update` with `status` | `status` on an own message, guarded so an equal value writes nothing. |
| `messages.reaction` | `reactions` JSON on the target. |
| `messages.delete` | The rows and their FTS5 entries are deleted. |
| `message-receipt.update` | Not stored; own-message status comes from `messages.update` (proposal). |
| `chats.upsert`, `chats.update`, `chats.delete` | The chat row's name, unread count, archive, pin and mute, guarded. |
| `contacts.upsert`, `contacts.update` | The contact row, guarded so an unchanged contact writes 0 rows (**measured** for a guarded upsert). |
| `groups.upsert`, `groups.update`, `group-participants.update` | `group_meta` and `name` on the group's chat row: one row per change, whatever the group's size. |
| `lid-mapping.update` | Re-key or merge as in [Identity](#identity-phone-numbers-and-lids). |
| `messaging-history.set` | Its `lidPnMappings` first, then contacts and chats, then messages newest first, within the history cap and the budget. `source = 'history'`. |
| `presence.update`, `call`, `labels.*`, `blocklist.*`, `newsletter.*` | Ignored. |

Message content is read through `normalizeMessageContent` and `getContentType`, never by probing `message.*` fields directly. Poll votes, if ever stored, go through `getAggregateVotesInPollMessage` (`Utils/messages.d.ts`). History chunks arrive already decoded by Baileys' `processHistoryMessage` as `messaging-history.set`, so ingest does no protobuf work of its own.

Every write is idempotent. The same event written twice leaves the same rows and writes 0 rows the second time, so a sync cut by a deploy converges on the next run.

## Sync

PR 7 builds it, using ingest from the first run.

### Lifecycle

1. One idempotent `ensureScheduled()` makes the alarm match the stored state. A paired account has an alarm at `next_sync_at`. Any other account has none, so an unpaired, pairing or revoked account never connects on its own. It runs after pairing completes, at the end of every run, after `auth.logout`, and in the `Account` constructor inside `ctx.blockConcurrencyWhile`. It reads `getAlarm()` first and writes only on a difference. An account paired before PR 7 is scheduled by its first request after the deploy (**inferred** from the lifecycle documentation).
2. The alarm runs one sync. The sync's outcome sets the next alarm time.
3. A sync connects, waits until WhatsApp has delivered what it queued (the done rule), writes as events arrive, and disconnects.
4. The `sync` command runs the same sync on demand. A `sync` call during a running sync joins it (**proposal**).
5. The connection that pairing opens becomes the first sync. It writes the history WhatsApp pushes, within the cap, and closes when its own done rule is met. `SETTLE_MS` and the 30-second settle timer in `src/wa/connection.ts` go away.
6. A deploy, runtime update or placement move ends a running sync with no shutdown hook (**documented**). The next run records `interrupted` and converges.

An alarm handler has a 15-minute wall-time limit, and a thrown alarm is retried up to 6 times (**documented**). The handler catches every error, records it, and calls `ensureScheduled()` itself, so the platform's retries never fire.

**The interval.** **Proposal:** `SYNC_INTERVAL_MINUTES` in the `vars` block of `wrangler.jsonc` and under `previews`, default `"15"`. One parser, `syncIntervalMs(env)` in `src/wa/sync-interval.ts`, accepts an integer from 1 to 1440. A missing or invalid value gives 15 minutes, and the next sync line carries `intervalFallback: true`. Every account on the deploy shares it. If alarms do not run on Free, the interval moves to the Cron Trigger's schedule in `wrangler.jsonc`.

### When a sync is done

What Baileys does (**read from source**):

- WhatsApp announces a queue with `<ib><offline_preview>`. Baileys answers once with `<offline_batch count="100">` (`Socket/socket.js` about 805-811) and never asks again. Whether the server sends the rest of a longer queue unprompted is **unverified**.
- When the server has sent the whole queue, Baileys emits `connection.update` with `receivedPendingNotifications: true` (`Socket/socket.js` about 832-840). The flag means the server finished sending, not that Baileys finished processing.
- Queued stanzas are processed afterwards, ten at a time with a yield between batches, and processing stops when the socket closes (`Utils/offline-node-processor.js`). So `messages.upsert` for queued messages can arrive after the flag.
- Baileys sends the receipt for a message (`Socket/messages-recv.js` about 1417) before it emits the message through a buffered function (about 1432; `Socket/chats.js` about 917). `end()` destroys the buffer without flushing it (`Socket/socket.js` about 472-507, `Utils/event-buffer.js` about 173-191). **Inferred:** a close, deploy or eviction in that window loses a message that WhatsApp counts as delivered. A message still in the queue has had no receipt and should come again.
- With history on, the first connection waits up to 20 s for a history notification (`Socket/chats.js` about 1099-1110). `HISTORY_SYNC_PAUSED_TIMEOUT_MS` (`Defaults/index.js`) emits `messaging-history.status` with `paused` 120 s after the last RECENT chunk.

**The rule** (**proposal**, **guessed** numbers, replaced by PR 7's measurements): a sync is done when the flag has arrived and no activity event has arrived for 2 s. A hard deadline of 60 s from the start ends it anyway. The first sync after pairing waits instead for `messaging-history.status` (`complete` or `paused`) or 5 minutes.

**Which events count as activity.** `WaSocket` in `src/wa/socket-options.ts` grows Baileys' `ev.process(handler)` (`Utils/event-buffer.d.ts` line 13), which hands over one map per emit or flush. Every key except `connection.update` and `creds.update` restarts the quiet period. The same map feeds ingest.

### State

	sync_state (one row)
	  last_success_at        INTEGER ms; null until the first ok run
	  last_attempt_at        INTEGER ms
	  last_outcome           TEXT 'ok' | 'partial' | 'failed' | 'cancelled' | 'skipped' | 'interrupted'
	  last_error_code        TEXT
	  last_error_message     TEXT
	  consecutive_failures   INTEGER, default 0
	  interrupted_runs       INTEGER, default 0; never reset
	  running_since          INTEGER ms while a run is in flight
	  running_trigger        TEXT 'alarm' | 'command' | 'pairing' | 'connect'
	  next_sync_at           INTEGER ms; null when not paired
	  newest_message_at      INTEGER ms
	  budget_day             TEXT, UTC date
	  budget_rows            INTEGER

Each outcome (**proposal**):

| Outcome | When | `consecutive_failures` | Next alarm |
|---|---|---|---|
| `ok` | Flag, then the quiet period, before the deadline | reset to 0 | now + interval |
| `partial` | Deadline or budget first | unchanged | now + interval, or 00:05 UTC after the budget |
| `failed` | No socket, no `open` within `CONNECT_WAIT_MS`, or WhatsApp closed first (not logged out) | +1 | now + interval × 2^failures, capped at 6 hours |
| `failed`, revoked | A `loggedOut` close; the session moves to `revoked` | unchanged | cleared |
| `cancelled` | `auth.logout` ended the run | unchanged | cleared |
| `skipped` | Not paired, a pairing in progress, revoked, or the budget spent. Never connects | unchanged | cleared, or 00:05 UTC for the budget |
| `interrupted` | `running_since` is set at startup: the run died with the old instance | +1, and `interrupted_runs` +1 | now + interval × 2^failures |

`sync` on an unpaired, pairing or revoked account fails with `conflict` and never connects. A logout during a run records `cancelled`, and every waiting caller gets `conflict`. An alarm during a run joins it. One alarm per object (**documented**): the sync owns it, and later scheduled work shares it through stored due times.

### What `sync` returns

**Proposal:**

	SyncResult
	  outcome           'ok' | 'partial'
	  trigger           'alarm' | 'command' | 'pairing' | 'connect'
	  joined            boolean
	  startedAt, durationMs
	  ended             'drained' | 'deadline' | 'budget'
	  messagesStored    number
	  eventsReceived    number
	  rowsWritten       number
	  newestMessageAt   number | null
	  lastSuccessAt     number | null
	  nextSyncAt        number | null

`failed`, `cancelled` and `skipped` return a command failure after `sync_state` is written: `conflict`, `upstream`, `timeout` or `budget`. `GET /status` reports the stored `sync_state` and the budget, which replaces a separate health command. Every read response carries `syncedAt`, the last successful sync, so a caller can see how stale the data is (**proposal**).

The `sync` command's effect is `fetch`. Every run makes WhatsApp tell senders their messages were delivered to this device (see [Sending and the service mode](#sending-and-the-service-mode)), and read-only mode still syncs, because a read-only service that never syncs has nothing to read.

### Commands that need WhatsApp

**Proposal**, for commands with effect `fetch`, `outbound` or `session` that ask for a connection:

- A command reuses the connection of a running sync.
- Without one, it connects, and that connection runs a sync with trigger `connect`: it writes what arrives and updates `sync_state`. A connection never receives without storing.
- After the last such command the connection lingers until the done rule is met, and at least 2 s after a send, for retry receipts. Then it closes.
- `auth.status` loses `connect: true`. The page's "check connection" button calls `sync`.

### History on first pairing

Today the session sets `shouldSyncHistoryMessage` to return false, so a paired device gets no history and no LID mappings, and Baileys warns about it (`Socket/socket.js` about 33-36). PR 7 turns it on for `INITIAL_BOOTSTRAP`, `RECENT`, `PUSH_NAME`, `NON_BLOCKING_DATA` and `ON_DEMAND`, and leaves `FULL` and `INITIAL_STATUS_V3` off, with `syncFullHistory: false`.

The service cannot ask WhatsApp for less: Baileys hard-codes `recentSyncDaysLimit: undefined` in the device properties it sends (`Utils/validate-connection.js` about 90, **read from source**). So the cap is on writing. **Proposal:** each chunk's messages are sorted newest first and written until `HISTORY_MESSAGE_LIMIT` (default 5,000, **guessed**) or half the day's budget. Chats, contacts and LID mappings from every chunk are written. Skipped history messages are gone from the device. They come back only through on-demand backfill, `fetchMessageHistory`, which asks the phone (`Socket/messages-recv.js` about 40-55) and so needs the phone online (**inferred**). Backfill is under [Later, if asked](#later-if-asked).

### Cost and offline limits

The only measured connection is an `auth.status` probe that stayed up for its 30-second settle: about 3.8 GB-s at 128 MB. At that cost a 15-minute interval spends 365 GB-s a day of 13,000. A pending timer keeps an object in memory and billed (**documented**). Baileys' event buffer sets a 30-second timer and untracked 100 ms timers, and `end()` clears only some of them (`Utils/event-buffer.js` about 34-53 and 141-167, **read from source**). PR 7 measures both.

WhatsApp disconnects linked devices "after 30 days of inactivity" ([About linked devices](https://faq.whatsapp.com/378279804439436/?locale=en_US), fetched 2026-12-13). Any interval under a day is far inside that. How long WhatsApp keeps undelivered messages for an offline device is not documented. PR 7 measures it up to the longest gap it waits for.

## REST API

PR 4 builds the routing layer. Later pull requests add routes.

### Rules

- **One route table**, `ROUTES` in `src/api/routes.ts`. Each row has a method, a path under `/v1/accounts/:account`, a command name, and where each parameter comes from: `path`, `query` or `body`. The router builds the command's raw parameters from those sources and calls `Account.execute`. The command's valibot schema validates them. A route adds no logic of its own.
- **No JID, phone number or message text in a URL.** Cloudflare's invocation log records each request's URL (**documented** for the path; **inferred** for the query string, so the design assumes it). Paths carry only the account name and opaque store ids (`chat_42`, `msg_9001`). A JID is a field in a response body. A phone number or a search text goes in a `POST` body. The type of a route's query parameters is a closed union (`'cursor' | 'limit' | 'kind' | 'force'`), so a phone number cannot be added to a query string without changing that type.
- **Pagination by cursor.** A list returns `{ items, nextCursor, syncedAt }`. `nextCursor` is an opaque base64url string encoding the last row's sort key (`ts` and `id`), or null. `limit` defaults to 50, maximum 200.
- **One error shape**: `{ "error": { "code": "<code>", "message": "<text>" } }`. The status comes from `HTTP_STATUS` in `src/http.ts`: `params` 400, `unauthorized` 401, `forbidden` 403, `not_found` 404, `conflict` 409, `budget` 429 with `Retry-After`, `internal` 500, `upstream` 502, `timeout` 504. `unauthorized`, `not_found` and `budget` are new.
- **Bearer authentication**, as today: `Authorization: Bearer <API_TOKEN>`, compared by `tokenMatches`.
- **Logs.** `Account.execute` writes the command line. The gateway adds no line, because Cloudflare already logs every invocation.

### Routes

All under `/v1/accounts/:account`, except the first two.

| Method | Path | Command | Effect | Parameters | PR |
|---|---|---|---|---|---|
| GET | `/v1/version` | none | | | built |
| GET | `/internal/handshake` | none | | | built |
| GET | `/status` | `auth.status` | session | none | 4 |
| POST | `/pairing` | `auth.start` | session | body: `method`, `phone` | 4 |
| DELETE | `/pairing` | `auth.cancel` (new) | session | none | 4 |
| DELETE | `/session` | `auth.logout` | session | query: `force` | 4 |
| POST | `/sync` | `sync` | fetch | none | 7 |
| GET | `/chats` | `chats.list` | read | query: `kind`, `cursor`, `limit` | 8 |
| POST | `/chats/lookup` | `chats.lookup` | read | body: `phone` | 8 |
| GET | `/chats/:chat` | `chats.get` | read | path: `chat` | 8 |
| GET | `/chats/:chat/messages` | `messages.list` | read | path: `chat`; query: `cursor`, `limit` | 8 |
| POST | `/messages/search` | `messages.search` | read | body: `query`, `chat`, `cursor`, `limit` | 8 |
| GET | `/messages/:message` | `messages.get` | read | path: `message` | 8 |
| GET | `/contacts` | `contacts.list` | read | query: `cursor`, `limit` | 8 |
| POST | `/messages` | `messages.send` | outbound | body: `chat` or `phone`, `text`, `replyTo` | 9 |
| GET | `/messages/:message/media` | `media.get` | fetch | path: `message` | 10 |

Changes from the list proposed to the owner, each a **proposal**:

- **Search is `POST /messages/search`, not `GET /messages/search?q=`.** Search words are message content and can be a phone number, and Cloudflare records the URL.
- **Groups are chats.** `GET /groups` is gone. `GET /chats?kind=group` lists groups and `GET /chats/:chat` includes `group` (subject, description, participants). One id space, so a client never maps a group id to a chat id.
- **Send is `POST /messages`, not `POST /chats/:id/messages`.** A first message to a number has no chat id yet. The body names `chat` or `phone`.
- **`POST /chats/lookup` is added.** A client that knows only a phone number sends it in the body and gets the chat id, the JIDs and the contact, or `not_found`. It reads the store only.
- **`DELETE /pairing` maps to a new `auth.cancel`.** The rule "cancel only a pairing the phone has not accepted" lives today in the page handler (`cancelPairing` in `src/ui/handler.ts`). It moves into `Session`, so REST clients and the page share it.
- **`GET /status` carries the sync state** once PR 7 lands, instead of a separate health command.

The RPC route `POST /v1/accounts/:account/commands/:name` is removed in PR 4, once the three auth commands have routes. The pairing page does not use it: it calls `Account.execute` directly.

**OpenAPI.** **Proposal:** not built until a client needs it. The route table plus the valibot schemas hold everything needed to generate `GET /v1/openapi.json` with a JSON Schema converter for valibot, in one small pull request.

### Search

**Proposal:** a search query is split into tokens, and each token is quoted as an FTS5 phrase, so user input cannot form FTS5 syntax or raise a syntax error. Results come newest-stored first (`ORDER BY rowid DESC` on the FTS table) with a limit. **Inferred:** ordering by relevance (`bm25`) scores every match before the limit applies, so a common word would read every matching row against the 5 million a day. A chat filter keeps the FTS index first (`+m.chat_id`), as the spike measured.

## Sending and the service mode

**Two layers.** The first is built: `defineCommand` refuses an `outbound` command in read-only mode before it parses parameters (PR 2c). PR 9 adds the second, so a misclassified command still cannot send. The Baileys socket stays inside `src/wa/`. `Session` exposes a narrow `Fetcher` (history requests, media re-upload requests, `onWhatsApp`) to any command that needs WhatsApp, and a `Sender` (`sendMessage`) only to `outbound` commands and only when the mode is `read-send`. In read-only mode `Session` has no `Sender` to give and throws `forbidden`. A lint rule allows `import ... from 'baileys'` only under `src/wa/`.

**The first outbound command**, `messages.send` (**proposal**):

- The send is Baileys' `sendMessage(jid, content, options)` (`Socket/messages-send.d.ts` line 36). The service builds no message protobufs of its own.
- The target is `chat` (a store id) or `phone`. A phone with no stored chat is resolved with Baileys' `onWhatsApp` (`Socket/chats.d.ts` line 118), which connects. The chat row is created from the answer.
- The send writes an outbox row before dispatch and aborts if that write fails.
- It retries once, and only for errors raised before transmission. An ambiguous outcome is reported as ambiguous and never resent.
- The sent message is stored like a received one, with `from_me` set and `status` from Baileys' acknowledgements.
- Baileys answers a recipient's retry request by calling the socket's `getMessage` (`Socket/messages-recv.js` about 1061, **read from source**). The session supplies one that reads `raw` from the store.

**What Baileys sends without any command** (**read from source**, `AGENTS.md` "What Baileys sends on its own" has the lines):

- Presence `unavailable` on every open, when the account has a name (`markOnlineOnConnect: false`).
- A receipt of type `inactive` for every incoming message, so senders may see "delivered" at the next sync.
- Message acknowledgements, and retry requests when a message fails to decrypt (`sendMessageAck`, `sendRetryRequest` in `Socket/messages-recv.js`).
- With PR 7: history and app-state protocol messages to the owner's own devices.

It never sends read receipts or `available` presence unless a command asks. Whether the `inactive` receipts can be withheld in read-only mode without breaking delivery is **unverified**. **Inferred:** WhatsApp keeps redelivering a message that gets no receipt, so withholding them would break the sync. The pairing page already tells the owner that senders may see messages as delivered.

## Media on demand

**Proposal.** No R2. `GET /messages/:message/media` runs `media.get` (effect `fetch`, no WhatsApp socket) in the `Account`:

1. Decode the message from `raw` and pass its media part to Baileys' `downloadContentFromMessage` (`Utils/messages-media.d.ts` line 92), which fetches the file from WhatsApp's CDN (one subrequest) and decrypts it as it streams. `downloadMediaMessage` (`Utils/messages.d.ts` line 87) is the same with message unwrapping, and either serves.
2. Stream the decrypted bytes to the client with `Content-Type` and `Content-Length`.
3. Check the HMAC as the bytes pass. This is the one custom piece, because Baileys' download path does not check it: `createHmac` appears only in the upload path of `Utils/messages-media.js` (about 324, **read from source**). On a bad MAC the stream is aborted, so the client sees a truncated body, and the log line says `media_mac`. A file of 1 MiB or less (**guessed**) is buffered and checked first, so it fails cleanly with 502.

Baileys returns a Node `Transform` stream, built with `Readable.fromWeb` over `fetch` (`Utils/messages-media.js` about 298-307). Whether that runs under `nodejs_compat` in `workerd` is **unverified**. PR 10's first unit test settles it. If it does not run, the fallback is the spike's own `node:crypto` stream, with the reason written next to it.

What is lost: there is no archive. Each request fetches from WhatsApp again. Once WhatsApp's CDN has dropped a file, the endpoint returns `not_found`, and getting it back needs Baileys' `updateMediaMessage` (`Socket/messages-send.d.ts` line 35) through the phone (later, if asked). How long the CDN keeps media is **unverified**.

CPU: the spike decrypted 100 MiB in 85 ms (**measured**, local). If a Durable Object event gets 30 s on Free, size is not a concern. If it gets 10 ms, about 11 MiB fits per request (**inferred**), and `MEDIA_MAX_BYTES` caps downloads with `params` above it.

## Logging

Built in PR 2d. The owner asked for it: "make sure you add logs so it will be easy to monitor production for errors and for timings". `AGENTS.md` ("Logging") documents it in full.

- One structured JSON line per command, connection attempt and pairing, written only by `log` in `src/log.ts`. Lint forbids the console anywhere else.
- Every line has `kind`, `outcome`, and on failure `error: { code, message }`. A caller's mistake logs at warning level and a real failure at error level, from one table, `LEVEL`.
- Nothing that identifies a person is logged: no tokens, JIDs, phone numbers, message text, parameters, pairing codes or QR text. Every string passes through `redact`.
- PR 7 adds the kinds `sync` and `alarm`, and the connection endings `drained`, `deadline` and `budget`. PR 10 adds `media`. Every new path logs through the same helper. A reviewer sends back one that does not.

## Build and deploy

- `ws` is aliased to the shim, and `scripts/extract-wasm.mjs` turns Baileys' base64 WASM into a static import. Both rerun on a Baileys bump. Baileys is pinned to an exact version, and `npm run test:canary` catches a broken patch or a protocol change.
- Workers Builds deploys `main` to production and builds a Preview per branch, with its own Durable Object namespace, so a Preview cannot reach the production session. Previews do not inherit production secrets or top-level `vars`: `wrangler.jsonc` repeats them under `previews`.
- A change that adds a Durable Object migration cannot be rolled back with `wrangler rollback`.
- No pull request may add a product, binding or setting that needs a paid plan or a payment method. One that adds a product cites its free allowance from Cloudflare's current documentation and adds a row to [Free tier budget](#free-tier-budget). One that writes rows states its rows per message and checks them against the budget.

## Pull requests in landing order

	built:  PR 1 ─> PR 2 ─> PR 2b ─> PR 2c ─> PR 2d
	next:   PR 3 remove port ─> PR 3b Baileys ─> PR 4 REST ─> PR 5 store ─> PR 6 ingest ─> PR 7 sync ─> PR 9 send
	                                                          └────────> PR 8 read endpoints ──────────┴─> PR 10 media

- Baileys before custom code (owner decision 7). Before writing a helper, check whether Baileys exports it (`node_modules/baileys/lib/index.d.ts` re-exports `Utils`, `Types`, `Defaults`, `WABinary`, `WAProto`, `WAUSync`). Keep custom code only where Baileys has nothing equivalent or its implementation cannot run on Cloudflare's runtime, and write the reason next to the code. A reviewer sends back a helper that duplicates a Baileys export.
- PR 8 depends on PRs 4 and 5 only, so it can run beside PRs 6 and 7 on fixture rows.
- Review-gated before merge: PR 7 (it consumes WhatsApp's queue) and PR 9 (anything that sends).
- Every live check runs against a deployed Worker on the Free plan, driven with `curl`. Every perf check records its baseline first.
- A live check that pairs or sends uses a secondary number, with the owner.

### PR 1: scaffold and handshake canary

- [x] Depends on: nothing.
- [x] Files: `package.json`, `wrangler.jsonc`, `tsconfig.json`, `vitest.config.ts`, `src/gateway.ts`, `src/account.ts`, `src/wa/handshake.ts`, `src/wa/ws-shim.ts`, `scripts/extract-wasm.mjs`, `test/ws-shim.test.ts`, `test/gateway.test.ts`, `test/handshake.test.ts`.
- [x] Change: a Worker and an `Account` Durable Object with one internal route that opens a Baileys socket and returns whether WhatsApp issued a pairing ref. Every route requires a bearer token.
- [x] Result: `GET /internal/handshake` returns `{"ok":true}`.
- [x] Unit: the `ws` shim passes open, binary message, close, and error cases against a local WebSocket server. `npm test` runs 10 tests.
- [x] Live: deploy, call the route 10 times over an hour. Pass: 10 of 10 return a pairing ref. This check answers the shared-IP, `CF-Worker`, `Origin`, and production WASM questions. Result on 2026-12-13, on the Free plan: 10 of 10 production calls passed over 61 minutes (366 to 856 ms), and 2 of 2 passed on a CI-built Preview. The operator merged after 6 calls, and the last 4 also passed.
- [x] Perf: startup time from the deploy output under 400 ms. Bundle under 10 MiB. Measured at deploy: 36 ms startup, 6.2 MiB bundle.

### PR 2: session and pairing

- [x] Depends on: PR 1.
- [x] Files: `src/wa/auth-store.ts`, `src/wa/session.ts`, `src/wa/session-state.ts`, `src/wa/connection.ts`, `src/wa/socket-options.ts`, `src/commands/`.
- [x] Change: Baileys auth state on Durable Object SQLite, QR and phone-code pairing, `auth.status`, `auth.logout`, and a revoked-session marker. Commands declare their parameters as valibot schemas.
- [ ] Result: you pair a phone through the API and `auth status` reports paired. Not shown yet: nobody has paired a real phone. A QR pairing start on production, on the Free plan, took about 1.4 s and returned a QR.
- [x] Unit: key store get, set, and delete round-trip, and a failed write rolls the whole call back. The pairing flow runs against a fake socket: QR and code pairing, the restart after acceptance, both timers, and every logout case. Coverage of `src/` is 100% and `npm test` fails below that.
- [ ] Live: pair a secondary number. Redeploy. Pass: `auth status` still reports paired and the socket reconnects without a new QR.
- [ ] Live: run `auth.logout`. Pass: the phone's linked-devices list no longer shows the device. Record what WhatsApp sends back to the `remove-companion-device` request, so a later change can wait for that answer and report `unlink: 'confirmed'` instead of `'requested'`.
- [ ] Perf: none. Record `skip: no hot path`.
- Note: a device paired before PR 7 receives no history and no LID mappings, because the session sets `shouldSyncHistoryMessage` to skip them. Pair with a number you can unlink and pair again after PR 7.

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
- Carried to PR 9 (send): the second layer, so that in read-only mode a command is never handed a socket that can send.
- Carried to PR 7 (sync): what Baileys sends without a command. `AGENTS.md` ("What Baileys sends on its own") has the files and lines.

### PR 2d: structured logs

- [x] Depends on: PR 2c.
- [x] Files: `src/log.ts`, `src/account.ts`, `src/account-name.ts`, `src/wa/connection.ts`, `src/wa/session.ts`, `src/ui/handler.ts`, `.oxlintrc.json`, `scripts/lint-config.test.mjs`, `test/log.test.ts`, `test/helpers.ts`.
- [x] Change: the shared log helper from [Logging](#logging). `Account.execute` logs every command. `Connection` reports every connection attempt and `Session` every pairing, and the `Account` logs both. Only `src/log.ts` writes to the console.
- [ ] Result: each command call and each connection attempt appears as one JSON line in Workers Logs, with its outcome and duration. Not shown until the live check below.
- [x] Unit: the exact fields and level of every kind and ending, durations on the fake clock, a command that throws still logs once, a line that cannot be written leaves the command's result unchanged, the redaction table, 100,000 characters redacted under 20 ms, and planted secrets kept out of every line on success and failure paths. Three leaks were planted one at a time, and tests failed for each: parameters appended to an error message, `redact` skipped, the result attached to ok lines.
- [ ] Live: deploy, call `auth.status` with and without `connect: true`, and call it with a bad parameter. Pass: three lines in Workers Logs with the right outcomes and durations.
- [x] Perf: none. `skip: one console call per run`. `redact` reads at most 1,000 characters: 100,000 characters took about 0.02 ms in Node 22 on 2026-12-13, where the first version took 1.6 s for 64,000.

### PR 3: remove the wacli port

- [ ] Depends on: nothing new.
- [ ] Files: delete `src/store/`, `test/store/`, `test/fixtures/store/`, `tools/` (the Go oracle `tools/fixtures/`, its generators and tests, `tools/tsconfig.json`). Edit `package.json` (drop the `fixtures` script), `.github/workflows/ci.yml` (drop `tools/fixtures/*.test.mjs`), `vitest.config.ts` (drop the `unit-store` project and its exclude), `.oxlintrc.json` (drop the `*.generated.ts` and `test/fixtures/**` ignores), `AGENTS.md`, `spikes/free-tier/`. Add `src/db/sql.ts` and `test/sql.test.ts`.
- [ ] Change: `inList` moves to `src/db/sql.ts` with its 5,000-value test, and the guard test against hand-built `?` lists moves to scan all of `src/`. `AGENTS.md` loses "The store port" and the store rows of "Layout", keeps the SQLite limits with the new path, and keeps the two lessons listed in [Lessons carried from the port](#lessons-carried-from-the-port). The gate loses `tools/fixtures/*.test.mjs` and the Go requirement. `spikes/free-tier/rows-written.test.ts` imports `src/store/`, so it is reduced to the lean measurements, and its README points to the main unit project.
- [ ] Result: no Go, no generated schema, no store. `grep -rn "src/store\|tools/fixtures\|fixturegen" src test scripts .github package.json vitest.config.ts AGENTS.md` prints nothing.
- [ ] Unit: the gate passes with coverage at 100%. The `inList` test passes from its new path.
- [ ] Live: none. Record `skip: nothing deployed imports the store`. The Preview build passes.
- [ ] Perf: none. Record `skip: no runtime change`.

### PR 3b: replace custom code with Baileys' where possible

- [ ] Depends on: PR 3.
- [ ] Scope: every module under `src/` that does something Baileys already exports. Candidates named so far: the auth store, connection and session state, the WhatsApp version fetch and cache, error description, JID and phone helpers, and the waiting helpers (`deferred`, `withTimeout` in `src/wa/connection.ts`).
- [ ] Files and the Baileys export that replaces each: from the audit, to be filled in.
- [ ] Not in scope, and not to be deleted, because Baileys as shipped cannot run on `workerd`:
	- the `ws` shim, `src/wa/ws-shim.ts`, aliased for `ws` in `wrangler.jsonc` and `vitest.config.ts`: Baileys' `ws` throws `ws does not work in the browser` in `workerd` (**measured**);
	- the extracted WASM, `scripts/extract-wasm.mjs` and `src/gen/`: `whatsapp-rust-bridge` inlines base64 WASM that `workerd` cannot compile at runtime;
	- the PBKDF2 shim for the pairing-code key: Baileys derives it with `subtle.importKey` and `deriveBits` (`Utils/crypto.js` about 104-110), which another branch is replacing in JavaScript for `workerd`.
- [ ] Not in scope: `AuthStore`, unless the audit finds otherwise, because Baileys' only persistent store, `useMultiFileAuthState`, writes files with `fs/promises`.
- [ ] Change: each listed module calls the Baileys export instead, or keeps its code with a one-line reason next to it.
- [ ] Result: every custom helper left in `src/` either has no Baileys equivalent or carries its reason.
- [ ] Unit: the existing tests pass unchanged, which shows behaviour is kept. Coverage stays at 100%. Each replaced module's tests assert what its callers observe, not which function it calls.
- [ ] Live: `npm run test:canary` completes the handshake. On a Preview, `GET /internal/handshake` returns `{"ok":true}` and a QR pairing start returns a QR.
- [ ] Perf: none. Record `skip: same calls, same paths`. The bundle size from the deploy output does not grow by more than 100 KiB.

### PR 4: REST routes, auth commands moved

- [ ] Depends on: PR 3b.
- [ ] Files: `src/api/routes.ts`, `src/api/router.ts`, `src/gateway.ts`, `src/http.ts`, `src/commands/auth.ts`, `src/commands/registry.ts`, `src/wa/session.ts`, `src/ui/handler.ts`, `test/api*.test.ts`, `test/gateway.test.ts`, `test/service-mode.test.ts`.
- [ ] Change: the route table and router from [REST API](#rest-api), with the four auth routes. `auth.cancel` is added, and the page's cancel calls it. The error body becomes `{ error: { code, message } }` on every API response, 401 and 404 included. `COMMAND_ROUTE` and its handler are deleted.
- [ ] Result: `curl -X POST .../v1/accounts/default/pairing -d '{"method":"qr"}'` returns a QR. The old RPC route returns 404.
- [ ] Unit: every route's command exists and every path or query parameter is a key of that command's schema; a parameter from the wrong source is rejected with `params`; each error code gives its status and the one shape; a store-id path parameter that does not match `chat_[0-9]+` or `msg_[0-9]+` gives 404; `auth.cancel` ends a pairing at each waiting stage and does nothing after acceptance; a request without the token gets 401 in the shape; the page still pairs and cancels.
- [ ] Live: on a Preview, run `GET /status`, `POST /pairing` with QR, `DELETE /pairing`. Pass: 200, 200, 200, and no invocation log for the Worker shows a path or query with a run of 7 or more digits.
- [ ] Perf: metric is `$workers.cpuTimeMs` of the gateway on API requests in Workers Logs. Pass: p99 under 5 ms of the 10 ms limit.

### PR 5: the lean store

- [ ] Depends on: PR 3.
- [ ] Files: `src/db/sql.ts` (the counting `Sql` wrapper), `src/store/schema.ts`, `src/store/chats.ts`, `src/store/messages.ts`, `src/store/contacts.ts`, `src/store/search.ts`, `src/store/ids.ts`, `src/wa/auth-store.ts`, `test/store/*.test.ts`.
- [ ] Change: the tables in [The store](#the-store), created in one idempotent schema step beside the auth tables; typed functions to upsert and read each table, re-key and merge a chat, and search; opaque ids and cursors; `AuthStore` moved onto `Sql`, so its rows count toward the budget. Nothing calls the store from a command yet.
- [ ] Result: the store answers every query the read endpoints need, on fixture rows.
- [ ] Unit: upserts are idempotent; a chat keyed by phone is re-keyed by a mapping, and two rows merge into one with their messages; an edit, revoke and delete keep the FTS index equal to the `text` column; search quotes user input, so `"`, `*`, `NEAR(` and `-` neither fail nor change the query; pagination returns every row once across pages, with more rows than the default limit; `inList` serves every list.
- [ ] Budget: rows written, counted by `Sql`. Pass: a new text message with an existing chat at most 4; 100 text messages in one transaction with one chat update at most 410; a media message without caption at most 3; an unchanged contact or chat upsert 0; a new contact at most 3.
- [ ] Budget: rows read on a 100,000-message fixture. Pass: a page of 50 messages in one chat reads at most 60 rows; a search for a word in 20,000 messages with `limit` 50 reads at most 1,000 rows (**guessed** threshold; record the number).
- [ ] Perf: search with a chat filter on 100,000 messages in the test pool. Pass: under 100 ms. Baseline: 2 to 8 ms in the spike.
- [ ] Perf: storage. Record bytes per message from `databaseSize` for 1,000 fixture messages built from real Baileys message shapes, with and without `raw`.

### PR 6: ingest

- [ ] Depends on: PR 5.
- [ ] Files: `src/ingest/*.ts`, `test/ingest/*.test.ts`, `test/fixtures/events/*.ts`.
- [ ] Change: the mapping in [Ingest](#ingest), as one function that takes the map `ev.process` hands over and writes it in one transaction. The history cap and the budget stop are inputs. Nothing connects.
- [ ] Result: every event type the service stores has a tested mapping, before any sync takes WhatsApp's queue.
- [ ] Unit: constructed events of the exact Baileys 7 types (built with `proto` from `baileys`), one per row of the mapping table: a DM keyed by LID with `remoteJidAlt`, a DM keyed by phone then mapped, a group message with `participantAlt`, an edit, a revoke, a reaction, an own message's status, a history chunk larger than the cap (newest kept, oldest dropped, count reported), protocol and reaction messages not stored as rows, `status@broadcast` skipped. The same map written twice writes 0 rows the second time.
- [ ] Budget: rows written per stored message through ingest, in a 100-message map. Pass: at most 4.1 counted per text message.
- [ ] Live: none. Record `skip: nothing connects`. PR 7 proves it against WhatsApp.

### PR 7: scheduled and on-demand sync

- [ ] Depends on: PRs 4 and 6. Review-gated.
- [ ] Files: `src/wa/sync.ts`, `src/wa/sync-state.ts`, `src/wa/sync-interval.ts`, `src/wa/connection.ts`, `src/wa/socket-options.ts`, `src/wa/session.ts`, `src/commands/sync.ts`, `src/commands/auth.ts`, `src/commands/registry.ts`, `src/api/routes.ts`, `src/account.ts`, `src/log.ts`, `src/ui/`, `wrangler.jsonc`, `test/fake-whatsapp.ts`, `test/sync*.test.ts`.
- [ ] Change: everything in [Sync](#sync): `sync_state`, the `sync` command and `POST /sync`, the alarm handler, `ensureScheduled()`, the done rule, the join, the backoff, the budget stop, connections for commands, history on, and the first sync on the pairing connection. `SETTLE_MS` is deleted. `GET /status` reports `sync_state`. `test/fake-whatsapp.ts` gains `ev.process` and helpers to emit the queue flag and deliver events.
- [ ] Result: with no client attached, the account syncs on schedule and stores what arrives. `POST /sync` returns fresh state.
- [ ] Unit: the interval parser and its fallback; the done rule (flag then quiet, activity extending it, no flag reaching the deadline); each outcome row with its alarm time; two concurrent `sync` calls open one socket; an alarm during a run joins it; `conflict` without connecting for unpaired, pairing and revoked; `budget` without connecting when spent, and `ended: 'budget'` mid-run with every emitted event still written; a stale `running_since` gives `interrupted` and one log line; `ensureScheduled()` writes nothing on a second call; the alarm handler never throws; a completed pairing runs the first sync and closes with no 30-second settle.
- [ ] Live, first: deploy and let one alarm fire. Pass: the `alarm` log line appears within a minute of `next_sync_at`. If no alarm fires on the Free plan, switch to one Cron Trigger that calls `sync` on each account, and record it here.
- [ ] Live: pair a secondary number with history on. Pass: the first sync stores history up to the cap, `rowsWritten` matches the budget columns, and a second sync adds nothing old.
- [ ] Live: busy gap. Send about 150 messages from a second phone while the account is offline, then run one sync. Pass: all 150 are in the store, with matching ids. If about 100 arrive, record whether the next sync brings the rest.
- [ ] Live: 24-hour soak at the default interval, with one deploy in the middle and a message sent during the deploy. Pass: every alarm ran, every sync but the one the deploy cut recorded `ok`, the cut one recorded `interrupted`, and the message is in the store after the next sync. **If WhatsApp does not deliver everything it queued, stop.**
- [ ] Live: leave the account unsynced for at least 24 hours with messages sent. Pass: the next sync stores all of them.
- [ ] Perf: duration of one sync from the logs after a quiet gap and after the busy gap, and billed GB-s per day from the dashboard. Pass: a quiet-gap sync under 10 s, and under 120 GB-s a day at 15 minutes. Correct [Cost and offline limits](#cost-and-offline-limits) with the numbers.
- [ ] Perf: no timer outlives `end()`. Metric: billed duration over idle intervals minus logged sync durations × 0.125 GB. Pass: about 0.
- [ ] Budget: rows written per stored message from the dashboard against the sum of `rowsWritten` for a day. Record the ratio. Above 1.5, raise the FTS allowance in `Sql`.
- [ ] Perf: peak memory and `cpuTimeMs` of the `Account` during the first history sync. If an event fails on CPU, turn history off and record why.

### PR 8: read endpoints

- [ ] Depends on: PRs 4 and 5.
- [ ] Files: `src/commands/chats.ts`, `src/commands/messages.ts`, `src/commands/contacts.ts`, `src/commands/registry.ts`, `src/api/routes.ts`, `test/api-read*.test.ts`, `test/service-mode.test.ts`.
- [ ] Change: `chats.list`, `chats.get`, `chats.lookup`, `messages.list`, `messages.search`, `messages.get`, `contacts.list`, each with effect `read` and a route. Every response carries `syncedAt` once PR 7 has landed.
- [ ] Result: a client lists chats, pages through a chat, searches, and finds a chat by phone number, all with JIDs only in bodies.
- [ ] Unit: each route on fixture rows; `not_found` for an unknown or malformed id; `chats.lookup` with the separators people type; a group chat with `group` details; cursors stable while new rows arrive.
- [ ] Live: on a Preview with a synced account, call each route. Pass: each returns 200, and no invocation log path holds a run of 7 or more digits.
- [ ] Perf: p50 of `messages.list` under 50 ms at 100,000 messages, from `$workers.wallTimeMs`.

### PR 9: send

- [ ] Depends on: PRs 7 and 8. Review-gated.
- [ ] Files: `src/wa/session.ts`, `src/wa/sender.ts`, `src/commands/define.ts`, `src/commands/send.ts`, `src/store/outbox.ts`, `src/api/routes.ts`, `.oxlintrc.json`, `test/send*.test.ts`, `test/service-mode.test.ts`.
- [ ] Change: [Sending and the service mode](#sending-and-the-service-mode): `Fetcher` and `Sender`, the lint rule on `baileys` imports, `getMessage` from the store, `messages.send` and `POST /messages`.
- [ ] Result: in `read-send`, a text sent through the API arrives once and is in the store.
- [ ] Unit: `POST /messages` gets 403 in read-only mode over HTTP; a command declared `fetch` that reaches for a `Sender` gets `forbidden`; the outbox row is written before dispatch; an error before transmission retries once; a disconnect after dispatch reports ambiguous and never resends; a phone with no chat resolves through `onWhatsApp` once.
- [ ] Live: in `read-send` on a Preview, send to a second phone you own, once with no sync running and once during a sync. Pass: each arrives once. Switch back to `read-only`. Pass: the same call gets 403.
- [ ] Perf: none. Record `skip: human-paced`.

### PR 10: media on demand

- [ ] Depends on: PR 8.
- [ ] Files: `src/media/*.ts`, `src/commands/media.ts`, `src/api/routes.ts`, `src/log.ts`, `test/media*.test.ts`.
- [ ] Change: [Media on demand](#media-on-demand).
- [ ] Result: `GET /messages/:message/media` returns the bytes the phone shows.
- [ ] Unit: first, Baileys' `downloadContentFromMessage` decrypts a recorded encrypted blob inside the Workers test pool; if it cannot run there, record why and use the spike's `node:crypto` stream. Then: the decrypted bytes match `fileSha256`; a bad MAC aborts the stream and logs `media_mac`; a small file with a bad MAC gets 502 before any byte; a message with no media gets `not_found`; a CDN 404 or 410 gives `not_found`.
- [ ] Live: download a 10 MB video and a photo. Pass: the SHA-256 matches `fileSha256`.
- [ ] Perf: peak memory and `cpuTimeMs` of the `Account` during the 10 MB download. Pass: memory under 64 MB. Set `MEDIA_MAX_BYTES` from the CPU figure.

## Later, if asked

- **Events out**: webhooks through Queues (10,000 operations a day, about 3,300 deliveries), one batch per sync.
- **History backfill**: `fetchMessageHistory` per chat, in counts of 50, inside the budget; needs the phone online.
- **Media re-upload**: `updateMediaMessage` for files the CDN dropped.
- **More outbound commands**: reactions, edits, revokes, media, read receipts, typing.
- **Admin commands**: groups, profile, chat archive, pin and mute.
- **Store upkeep**: storage caps, cleanup, stats.
- **OpenAPI description** generated from the route table.
- **Clients**: a CLI or an MCP server over the REST API.
- **Several accounts**: an account registry with a cap, and `ROWS_BUDGET` split between them.

## Decisions for you

Settled, in your words, are in [What the owner decided](#what-the-owner-decided). Open, each with the default an agent builds:

| # | Question | Default |
|---|---|---|
| 1 | The endpoint list | The table in [Routes](#routes), with the six changes listed under it. |
| 2 | Service mode as a deploy setting, or a toggle on the page | Deploy setting, as built. A caller holding only the API token cannot switch sending on. |
| 3 | The sync interval, and where it is set | `SYNC_INTERVAL_MINUTES` in `wrangler.jsonc`, 15 minutes, shared by every account. |
| 4 | What `sync` returns | The `SyncResult` summary. A second call joins a running sync. Every read carries `syncedAt`. |
| 5 | History depth on first pairing | Newest first, up to 5,000 messages or half the day's budget. The rest only through backfill, later. |
| 6 | Keep the raw Baileys payload | Yes, protobuf-encoded, thumbnails removed. Media needs it, and a missed field cannot be refetched. |
| 7 | Events out (webhooks) | Out of scope until you ask. |
| 8 | Daily write budget per account | `ROWS_BUDGET` 70,000 of the 100,000. Split it if you run several accounts. |
| 9 | Search order | Newest first, not by relevance, to stay inside 5 million rows read a day. |
| 10 | Which messages are not stored | Status updates, presence, calls, labels, per-member group receipts, poll votes. |
| 11 | How many accounts | One. The design allows more, with no registry yet. |
| 12 | Ban risk | Pair a secondary number until PR 7's soak passes. |
| 13 | The design details marked **proposal** above (done-rule timings, backoff, connection reuse, id format, page size) | Built as written, then corrected by the live checks. |

## What stays unproven

- **Whether alarms run on the Free plan.** Nothing deployed sets one yet. PR 7's first live check settles it. Fallback: one Cron Trigger calls `sync` on each account.
- **Which CPU limit a Durable Object gets on the Free plan.** 30 s per event (the limits table) or 10 ms (its FAQ). The pairing-code key derivation runs 106 ms of uninterrupted CPU inside the object (131,072 rounds of PBKDF2, being moved to JavaScript in another branch). A self-test in `GET /internal/handshake`, added in that branch, settles it after its deploy. Fallback if the object is held to 10 ms: pair by QR only, turn history off, and cap media at what fits. If ordinary message decryption does not fit either, the service cannot run on the Free plan, and the owner hears why.
- **Whether WhatsApp tolerates this client from Cloudflare's network over weeks.** PR 1 tested acceptance (10 of 10 on the Free plan). Nothing tests a ban that arrives later, or whether 96 short connections a day raise the risk.
- **Whether WhatsApp delivers everything it queued for a device that is offline most of the time, and for how long.** PR 7 tests gaps up to the longest one it waits for.
- **Whether closing after the done rule ever loses a message.** The receipt goes out before the buffered event reaches listeners (**read from source**). The quiet period makes the window small, not empty.
- **Whether a first history sync reaches a device that disconnects between syncs, and fits in 128 MB.** PR 7 tests it once.
- **Real billed duration per sync and per day**, and whether frames on an outbound WebSocket are billed as requests.
- **Whether billing counts FTS5 shadow rows.** PR 7 compares the dashboard with the logged counts.
- **What the service sees when a daily allowance runs out**, and whether auth state survives a failed write. The budget stop exists so this never happens. Nobody has run an account to the limit.
- **Storage per object on the Free plan**: 1 GB or 10 GB.
- **Gateway CPU in `workerd`.** The 7 to 9 ms for a first QR draw was measured in Node.
- **Whether the invocation log records the query string.** The design assumes it does.
- **Whether `inactive` receipts can be withheld** without breaking delivery. Inferred not.
- **How long WhatsApp's CDN keeps media.**
- **Whether `fetchMessageHistory` needs the phone online.** Inferred yes.
- **Whether Baileys' media download runs on `workerd`.** It returns a Node `Transform` stream. PR 10 tests it first.
- The rows-written and gateway-CPU numbers can be rerun with the scripts in `spikes/free-tier/`. None runs in CI.

## How this plan changed

- **Start.** A faithful port of wacli, checked method by method against the Go code by a fixture oracle: 41 tables, 45 triggers, 135 store methods, 116 commands, one RPC route per command, and an always-open socket like `wacli sync --follow`. PR 4a ported 67 store methods.
- **2026-12-13, scheduled sync.** The owner removed the always-open socket. A scheduled sync plus an on-demand `sync` replaced it, because an open outbound WebSocket keeps the object billed and a day of it is 10,800 GB-s of the 13,000 allowed.
- **2026-12-13, logs and service mode.** Built as PR 2d and PR 2c.
- **2026-12-13, Free plan only.** The audit measured wacli's schema at 18 to 23 rows written per message against 100,000 a day for the whole account, and excluded R2 and Cloudflare Access, which need payment details.
- **2026-12-13, Baileys and REST.** The owner dropped the port. The store is designed for this service (4 counted rows a message), commands are exposed as REST routes, wacli stops being the reference, and PR 3 deletes the port and its Go oracle. The old order built the sync before anything stored messages, so every sync in between would have taken WhatsApp's queue and dropped it. The new order builds the store and the event mapping first.
- **2026-12-13, Baileys before custom code.** The owner asked to replace custom code with Baileys' implementation where possible. PR 3b does that, and the rule binds every later pull request.
- **2026-12-13, Free plan confirmed.** The owner said the account is on the Free plan, so every live result so far ran on it.

`research/cmd-inventory.md` and `research/wa-layer-inventory.md` describe wacli and stay as background.

## Rerun the spikes

- `spikes/workerd-baileys/`: the throwaway handshake, schema and crypto spike. Steps: `git clone --depth 1 https://github.com/openclaw/wacli .cache/wacli`, then `npm install && npm run gen`, `npm run dev`, and `curl localhost:8790/qr`, `curl "localhost:8790/sql?n=100000"`, `curl "localhost:8790/crypto?mb=100"`. `/qr` contacts WhatsApp for a pairing ref and pairs nothing.
- `spikes/free-tier/`: rows written, rows per index, and gateway CPU. Its README says how.
