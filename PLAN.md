# Plan: a WhatsApp service on Cloudflare's Free plan

Written 2026-12-13. Baileys `7.0.0-rc14` from npm, Cloudflare documentation fetched the same day.

## What this service is

One Cloudflare Worker and one Durable Object per WhatsApp account. The object links to WhatsApp as a companion device through Baileys, syncs on a schedule and on demand, stores chats, messages and contacts in its own SQLite database, and answers REST calls from that database. It sends only when the deploy is in read-and-send mode. Everything runs on Cloudflare's Free plan.

The project began as a port of the Go CLI wacli. It is not one any more. wacli is no longer the reference, and nothing here aims to match its commands, schema or output.

## At a glance

**What exists** (built, merged and deployed by Workers Builds, except the last item):

- The message store (PR 5): `chats`, `messages`, `contacts` and the FTS5 index, with typed functions to upsert, read, page and search them, in `src/store/`; `Sql` in `src/db/sql.ts`, which counts every row read and written, and runs every statement `AuthStore` and the store make. Only ingest (PR 6) calls it.
- A Worker with bearer authentication, `GET /v1/version`, `GET /internal/handshake`, and REST routes for the auth commands (PR 4): `GET /status`, `POST /pairing`, `DELETE /pairing`, `DELETE /session` under `/v1/accounts/:account`. The RPC route is gone.
- Ingest (PR 6): `ingest(sql, events, options)` in `src/ingest/` writes the event map `ev.process` hands over into the store in one transaction, never throws, and returns the counters the sync reads back. 100 text messages cost 402 to 410 counted rows when they go to 1 to 5 existing chats (see [Ingest](#ingest) and [PR 6](#pr-6-ingest)). `Account` installs the buffer shim, because the edge has workerd's `utf8Write` bug. The sync (PR 7a) is its caller.
- The read endpoints (PR 8, built, not deployed): seven `read` commands and their routes (`chats.list`, `chats.get`, `chats.lookup`, `messages.list`, `messages.search`, `messages.get`, `contacts.list`) answer from the store, with names, quotes and reactions resolved once for each page, never `raw`, and times as ISO 8601 strings in UTC (see [Read responses](#read-responses)). **Not proven on a live account**: PR 8's Live and Perf boxes stay open.
- The `Account` Durable Object: Baileys auth state in SQLite, QR and phone-code pairing, logout, the revoked-session marker; and a server-rendered pairing page at `/ui`.
- Two replacements of custom code (PR 3b): the pairing page decodes the linked JID with Baileys' `jidDecode`, and `Promise.withResolvers` replaced a local helper. `AGENTS.md` ("Baileys first") lists what stays custom and why.
- Service mode (`read-only` or `read-send`) as a deploy variable checked inside every command, and one structured log line per command, connection attempt and pairing.
- Pairing by code under the edge's PBKDF2 cap (pull request #12): `src/wa/pbkdf2-shim.ts`, and a self-test, `src/wa/pairing-key-check.ts`, reported as `pairingKey` in the `GET /internal/handshake` response and as a log kind. The same endpoint also reports `protobufLongString` (PR 5), whether the runtime encodes a protobuf string of 40 characters or more (see [Tables](#tables)).
- CI with typecheck, lint, tests and a 100% coverage gate. Workers Builds deploys `main` and builds a Preview per pull request.
- No wacli port. PR 3 removed it, with its Go oracle. `src/db/sql.ts` holds `inList`, which builds an `IN` list under a Durable Object statement's 100-value cap, and `test/inlist-guard.test.ts` fails on a hand-built `?` list anywhere in `src/`.

Live on production, 2026-12-13 (**measured**; on the Free plan, **inferred** from decision 6 below): 10 of 10 handshake canaries passed (PR 1); a QR pairing start (`auth.start`) took about 1.4 s and returned a QR; smoke tests of the pairing page and the API passed; `command`, `connect` and `pairing` lines appeared in `wrangler tail`. A pairing start by code failed on the edge's PBKDF2 cap; #12 fixed it, and its self-test passed 3 of 3 on production and on its Preview, with the `Account` object running about 1 s of CPU in one event (see "Durable Object CPU" in [Free tier budget](#free-tier-budget)). The owner paired a real phone by QR code on 2026-12-14 (see PR 2 below).

Until PR 7a is deployed, nothing is synced or sent. **Inferred:** any connection made by the deployed version receives what WhatsApp queued, sends delivery receipts for it, and keeps none of it. Do not connect an account whose messages you need before PR 7a is deployed. After it, every connection stores what it receives, the page's "check connection" included. The phone paired on 2026-12-14 was paired with history off, so under the inference in [History on first pairing](#history-on-first-pairing) it has lost its initial history and must be unlinked and paired again before PR 7b if that history is wanted.

- The sync (PR 7a, merged as #23 and live on production since 2026-12-14; every run so far ends at its deadline, see [PR 7a](#pr-7a-scheduled-and-on-demand-sync)): `sync_state`, the `sync` command and `POST /sync`, an alarm every `SYNC_INTERVAL_MINUTES`, and one idempotent `ensureScheduled()`. Every socket the service builds stores what it receives through ingest, with the tap installed, and a run flushes Baileys' buffer into ingest before it ends the socket (see [Sync](#sync)). History is still off. **Not proven on a live account**: PR 7a's Live boxes stay open until it is deployed.

**What comes next**, in landing order:

1. PR 7a: merge, deploy, and its three live checks.
2. PR 7b: history and the first sync after pairing.
3. PR 7c: connections for commands that need WhatsApp.
4. PR 8: deploy it, and its live and perf checks.
5. PR 8a: finding a person by name, and an inbox read across chats.
6. PR 8c: OAuth for every caller, REST and MCP alike (owner decisions 13 and 14).
7. PR 8b: an MCP endpoint over the same commands; it goes live only after PR 8c.
8. PR 9: sending text.
9. PR 10: media download on demand.

**What is yours to decide**: the 19 questions in [Decisions for you](#decisions-for-you), each with a default an agent builds if you do not answer.

## How claims are labelled

- **Measured**: someone ran it. Local runs were single runs on one Mac, so treat them as order of magnitude.
- **Documented**: Cloudflare's or WhatsApp's own pages say so. Cloudflare sources are in `research/cloudflare-limits.md` or linked where cited.
- **Read from source**: the installed code says so, read but not run. Baileys claims refer to `node_modules/baileys/lib` at `7.0.0-rc14`. Line numbers are approximate.
- **Inferred**: reasoned from labelled facts. Not stated by a source and not run.
- **Unverified**: an open question. The text says what settles it.
- **Guessed**: a number picked without evidence, to be replaced by a measurement.
- **Proposal**: a design choice the owner has not made. Each one is the default to build, and [Decisions for you](#decisions-for-you) lists it.

## What the owner decided

Quoted exactly. Only these are settled.

1. **Scheduled sync, no always-open socket** (2026-12-13). "can we remove the always connected and just sync whatsapp every x minutes and then just read from the sql object?"; "we can have a sync command that trigger it on demand when we want fresh messages"; "yes, the plan is to have it in addition to the scheduled task that syncs".
2. **Logs for monitoring** (2026-12-13). "make sure you add logs so it will be easy to monitor production for errors and for timings".
3. **Service mode** (2026-12-13). "I want also to be able to configure the service to be read only or read and send mode".
4. **Free plan only** (2026-12-13). "make sure we are able to run everything on the free tier. if we can't let me know why".
5. **Baileys and REST** (2026-12-13). "change the plan to use baileyes from npm and export rest apis for the commands".
6. **The account is on the Free plan** (2026-12-13). Asked whether the Cloudflare account is on the free Workers plan today, the owner answered "Yes, free plan". **Inferred** from "today": the live results of 2026-12-13 ran on the Free plan. Nobody checked the plan at each run.
7. **Baileys before custom code** (2026-12-13). "replace any custom code we wrote with the baileys implementation if possible".
8. **Both pairing methods** (earlier). "implement both QR code pairing and a phone number with a code pairing".
9. **A lessons file** (earlier). "keep meaningful things you learn along the way to a markdown file in the repo so it can be used for later work of agents on this repo". That file is `AGENTS.md`.

10. **The main use** (2026-12-14). "The service is going to be used mainly to connect an AI agent to my personal WhatsApp". So volume is one person's traffic, and correctness matters more than squeezing the write budget.
11. **An MCP endpoint** (2026-12-14). "add MCP endpoint". See [PR 8b](#pr-8b-mcp-endpoint).
12. **The pairing method** (2026-12-14). "I paired with QR code". The real pairing of 2026-12-14 was by QR code. Pairing by code has not run with a real phone.
13. **OAuth, in its own pull request** (2026-12-14). "I want to add oauth but let's do it in it's own PR". See [PR 8c](#pr-8c-oauth). It replaces the token split of decision 16 as the way access is separated.
14. **What OAuth protects** (2026-12-14). Asked "What should OAuth protect: the agent's access through MCP, or every caller including REST?", the owner answered "Every caller". So OAuth covers the REST routes and the MCP endpoint alike.

This plan reads decision 8 as: no fallback may drop either method.

## Decisions for you

Open. Each row has the default an agent builds if you do not answer.

| # | Question | Default |
|---|---|---|
| 1 | The endpoint list | The table in [Routes](#routes). |
| 2 | Service mode as a deploy setting, or a toggle on the page | Deploy setting, as built. A caller holding only the API token cannot switch sending on. |
| 3 | The sync interval, and where it is set | `SYNC_INTERVAL_MINUTES` in `wrangler.jsonc`, 15 minutes, shared by every account. **Built in PR 7a.** |
| 4 | What `sync` returns | The `SyncResult` summary. A second call joins a running sync. Every read carries `syncedAt`. |
| 5 | History depth on first pairing | Newest first, up to 2,500 messages, and all history writes stop at half the day's budget. The rest only through backfill, later. |
| 6 | Keep the raw Baileys payload (`raw`) for every message, or only for media, polls and the messages this account sends | For every message, until you decide; ingest has no switch for it. The three uses of `raw` are media download, poll decryption and Baileys' retries of our own sent messages (`getMessage`), so the narrower choice keeps all three. **Measured** (2026-12-14, `test/store/storage.test.ts`, 1,000 messages of the shapes a chat holds, 40% sent by us, no polls): 683 bytes a message with `raw` for all, 569 for media, polls and our own, 287 with none. The narrower choice saves 17%, and only in storage: rows written are the same. A media-only rule (an earlier option, 501 bytes) would break poll decryption and retries, so it is not offered. |
| 7 | Events out (webhooks) | Out of scope until you ask. |
| 8 | Daily write budget per account | `ROWS_BUDGET` 70,000 of the 100,000: about 9,700 to 9,900 text messages a day when they arrive 100 to a map, about 7,700 when each map holds one, as live traffic does, both with 1 inferred Signal session row a message and without receipts (see [Free tier budget](#free-tier-budget)). Split it by hand if you run several accounts. |
| 9 | Search order | Newest message first, as the plan always said. A search page reads about 101 rows. The window that could have ranked by relevance is gone, so relevance (`bm25`) cannot be added later without reading every match of the words, which for a common word is most of the messages (**inferred**). |
| 10 | Which messages are not stored | Status updates, presence, calls, labels, per-member group receipts, poll votes. |
| 11 | How many accounts | One. The design allows more, with no registry yet. |
| 12 | Ban risk | Pair a secondary number until PR 7a's soak passes. |
| 13 | No JID, phone number or message text in a URL | Opaque ids in paths; phone numbers and search words in `POST` bodies, because Cloudflare logs every URL path. |
| 14 | The other design details marked **proposal** (done-rule timings, backoff, connection reuse, page size, the LID rule) | Built as written, then corrected by the live checks. |
| 15 | What ingest drops or leaves unsettled | Accepted as listed in [What ingest does not settle](#what-ingest-does-not-settle), each with the pull request that settles it. |
| 16 | How the agent's access is separated from the owner's | **Superseded by owner decisions 13 and 14**: OAuth for every caller, in its own pull request ([PR 8c](#pr-8c-oauth)). The split into an admin token and an agent token, recommended here before, is no longer the plan. Until PR 8c lands, the read routes ship behind the existing bearer token, which also reaches pairing and logout. The concern stays: every incoming message is untrusted text the agent reads, so a prompt injected through a message must not be able to unlink the device or switch pairing on. |
| 17 | Which chats the agent may send to, and which it may not read, before sending is built | **Recommendation, not yet your decision.** A list of chats the agent may send to (default: none) and a list it may not read (default: none), decided before PR 9 and applied in the commands, not in the model's prompt. |
| 19 | A daily bound on rows read, before the MCP endpoint goes live | **Open.** Default: no bound until you decide. Reads have no bound today. The Free plan allows 5,000,000 rows read a day for all accounts together; the worst pages measured read 953 to 5,097 rows ([Read responses](#read-responses)), so 1,000 to 5,000 such calls a day would spend it, and an agent in a loop can make them. What happens at the cap is **inferred** from the documentation ("further operations ... may fail"): SQL fails until 00:00 UTC, the sync and the auth store's writes included. Options: (a) a read meter kept in memory per account, refusing with `budget` and `Retry-After` past a share of the day, as the write budget does (`ROWS_BUDGET`); (b) a cap on the group members named per call (a group of 1,024 costs about 5,000 rows); (c) both. |
| 18 | Bring PR 7b (history sync) forward | **Finding, not yet your decision.** With history sync off (`shouldSyncHistoryMessage` returns `false`), every socket makes Baileys write a warning that disabling all sync keeps it from the initial LID mappings and leads to instability and session errors (`Socket/socket.js` line 36; seen on a real local socket on 2026-12-14 through the new logger lines). That is about 96 `warn` lines a day at 15 minutes until PR 7b. The default is to keep PR 7b in its place; the warning is a reason to bring it forward. |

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

- **One writer per account.** A Durable Object runs one event at a time and SQLite calls are synchronous, so the socket's writes and the store's writes commit in order without locks. Durable Object SQLite, not D1, because the auth state and the store must commit together.
- **Commands are the internal unit.** A REST route maps onto a command. Validation, the service-mode check and the log line live in the command path (`defineCommand` in `src/commands/define.ts`, `Account.execute` in `src/account.ts`), so the REST routes, the pairing page and the alarm all get them.
- **Reads never connect.** Commands with effect `read` or `local` answer from SQLite. A command that needs WhatsApp asks the session for a connection (see [Sync](#sync)).
- **Our own store.** Baileys 7 ships none: `makeInMemoryStore` appears nowhere in `node_modules/baileys/lib` (**read from source**). `AuthStore` stays ours too, for the reasons in [PR 3b](#pr-3b-baileys-replacements-and-what-stays-custom). Go in a container is out: Containers are not on the Free plan (**documented**).

## What the spikes settled

All **measured**, local `workerd`, 2026-12-13, in `spikes/workerd-baileys/` unless named.

| Question | Result | Consequence |
|---|---|---|
| Does Baileys run in `workerd`? | It throws `ws does not work in the browser`; a 50-line `ws` shim over `fetch` fixes it. | `ws` is aliased to `src/wa/ws-shim.ts`. |
| Does a Durable Object complete WhatsApp's handshake? | A pairing ref in 470 to 690 ms, 3 of 3; live, 10 of 10 (PR 1). | The design. |
| Is FTS5 fast enough? | 100,000 messages, chat filter: 0.6 to 1.8 s from the chat index, 2 to 8 ms from the FTS index (`+m.chat_id`). | Every search starts from the FTS index. |
| Does media download run? | Baileys' `downloadContentFromMessage` decrypted 100 KB in 14 chunks in the Workers test pool; `node:crypto` decrypted 100 MiB in 85 ms of CPU. | PR 10 uses Baileys' download. |

## Free tier budget

Every limit applies to the whole Cloudflare account, so all WhatsApp accounts on the deploy share it. Daily allowances reset at 00:00 UTC. Figures were read on 2026-12-13 from [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) (modified 2026-11-25), [DO limits](https://developers.cloudflare.com/durable-objects/platform/limits/) (2026-11-13), [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) (2026-12-11), [alarms](https://developers.cloudflare.com/durable-objects/api/alarms/) (2026-11-18), [Observability pricing](https://developers.cloudflare.com/observability/pricing/) (2026-11-11) and the pages in `research/cloudflare-limits.md`.

**What happens at a limit** (**documented**). Durable Objects: "If you exceed any one of the free tier limits, further operations on your Durable Objects may fail with an error." Worker requests: Error 1027 until midnight UTC. Worker CPU: Error 1102 for that request. Logs: ingestion stops until 00:00 UTC. **Inferred:** a sync that reaches the rows-written limit fails its writes, auth key writes included, so the service stops itself before the limit (see [The daily write budget](#the-daily-write-budget)).

| Limit (Free) | Figure | Expected use, one account | Headroom |
|---|---|---|---|
| Worker requests | 100,000 a day | API calls, plus at most 60 page loads per 3-minute pairing | large |
| Worker CPU per request | 10 ms, Error 1102 above it; `limits.cpu_ms` is Paid only | API requests 0 to 2 ms (**measured** on production). The QR page measured 5 to 40 ms before the account took over drawing the QR, and 0.03 ms warm in local workerd after it (below) | large once the edge figure after the change confirms it |
| Subrequests | 50 per request | a few per sync or download (**inferred**) | large |
| DO requests | 100,000 a day; alarms, RPC and WebSocket messages count, incoming WebSocket messages at 20:1 | under 1,000 (**inferred**) | about 100 accounts |
| DO duration | 13,000 GB-s a day, billed at 128 MB | 120 GB-s at a 15-minute interval if a sync lasts 10 s (PR 7a's pass mark); 365 GB-s if it lasts 30 s, like the one measured connection (3.8 GB-s) | 35 to 100 accounts |
| DO CPU per event | 30 s on the limits table (**documented**); the 10 ms in its FAQ does not apply (**measured**, below) | about 1 s for the code-pairing key, 136 ms for a QR pairing start, about 3 s for a 30-second connection that drains a queue (199 ms with none) | large up to 30 s; the 30 s itself unmeasured |
| SQLite rows written | 100,000 a day; each `setAlarm()` is one; deletes count | see below | **the binding limit** |
| SQLite rows read | 5,000,000 a day | bounded by a limit on every query; a page of a read command 5 to 5,097 rows ([Read responses](#read-responses)), with no daily bound yet (decision 19) | large for a person; an agent in a loop could spend it |
| SQLite storage | 5 GB for the account; per object the limits table says 10 GB and its FAQ "1 GB on the Free plan"; at the cap writes fail with `SQLITE_FULL`, the auth store's included (**inferred**: it shares the database), so a full account also stops keeping its Signal sessions. Nothing reports `databaseSize` yet: PR 7a should add it to `GET /status` beside `sync_state` | 683 bytes a message with `raw`, 569 with it for media, polls and our own messages only, 287 without (**measured**, 2026-12-14, `test/store/storage.test.ts`) | 157 days to 1 GB at 10,000 messages a day with `raw`, 189 with the narrower rule, 374 without; 4.3 years at 1,000 a day with `raw` |
| Alarms | 15 minutes wall time per invocation, at-least-once, 6 retries; availability on Free not stated anywhere | one per sync: at most 60 s, or 5 minutes for the first sync after pairing | **unverified** on Free |
| Workers Logs | 0.5 GB ingested a day, 7 days retention | about 400 lines a day at about 1 KB (**guessed** size) | large |
| Excluded | Containers (not on Free), R2 ("an R2 subscription" through a "checkout flow"), Cloudflare Access ("entering your payment details") | none | |

Also within limits, from the same pages: the bundle (6.25 MiB of 64 MiB, **measured**), 4 of 64 environment variables, Cron Triggers (5 per account, 10 ms CPU per run; the fallback if alarms do not run), Queues (10,000 operations a day, about 3,300 deliveries, unused), Workers Builds (3,000 minutes a month) and GitHub Actions (2,000 minutes a month, about 2 per CI run, **inferred** from 66 to 113 s runs).

**Rows written** (**measured** with `cursor.rowsWritten` in the Workers test pool, local `workerd`, 2026-12-13; scripts in `spikes/free-tier/`). "Counted" always means the cursor's count.

| Write | Counted rows |
|---|---|
| A table with no index, one insert | 1 |
| Each secondary or unique index on that table | +1 |
| One FTS5 insert, external-content or contentless | 1 |
| A chat update of an unindexed column | 1 |
| An upsert or update whose `WHERE` rejects it (nothing changed) | 0 |
| The lean message row (2 indexes) + its FTS5 entry | 4 |
| 100 lean messages + FTS5 entries + one chat update, in one transaction | 401 |

And on the real schema through the store's functions (**measured**, 2026-12-14, `spikes/free-tier/store-budget.test.ts`, after the review's changes): the schema, on first run, 15 rows, and 0 on a repeat; a new chat 4 (the row, `jid`, `alt_jid`, `chats_recent`); a text message in an existing chat 4; a media message without caption 3; the same message again 0; a chat update that moves `chats_recent` 2; the same update again 0; a new contact 3; the same contact again 0; an edit that changes the text 3 (the row, the old FTS5 entry deleted, the new one added); a revoke 2; 100 text messages and one chat update in one transaction 402; one message deleted 2 (the row and its entry); a chat's 100 messages deleted, 99 with text, 200; `deleteChat` of a chat with 10 text messages 21; an unread delta 1; a `lid-mapping.update` fill 2 for the chat and 2 for the contact, and 0 again. A delete counts one row per row deleted, not its index entries (**measured**). The `Sql` wrapper charged its 2-row allowance for each FTS5 entry written or deleted on top.

**Not in the cursor's count.** FTS5 shadow rows: one insert into a *plain* FTS5 table added 2, plus segment writes at commit. The store's contentless table adds 1.15 per entry, as the external-content table it replaced did (**measured**, 2026-12-14, the same for 100 events one at a time and for 100 in one transaction: one `messages_fts_docsize` row each, and 15 segment rows over the hundred). `Sql` charges 2, so the allowance is about 1.7 times the shadow rows. Whether billing counts them is **unverified**. `setAlarm()` has no cursor. Two more gaps in what `Sql` counts (**inferred** from how it reads the cursor, 2026-12-14): it adds a statement's rows when the statement ends, so a transaction that rolls back is still counted, while a statement that throws counts nothing; overcounting is the safe direction for a budget. And FTS5 reads its index through internal statements no cursor shows, so the search rows-read figures below are a lower bound on what Cloudflare bills. Each decrypted message also writes its Signal session (**inferred** at least 1 row), counted once `AuthStore` runs on `Sql` (PR 5).

**Rows per text message** (**measured**, 2026-12-14, Workers test pool, `test/ingest/budget.test.ts`). Through ingest a text message costs 4 counted rows, and each chat a map touches costs 2 more, once per map, for the update that moves its `chats_recent` entry. Budget rows add the FTS5 allowance, 2 a message with text. A new chat costs 4 more, a new contact 3, a changed push name 1, an unchanged contact 0. How many messages share a map therefore decides the cost:

- **Batched**: 100 messages to 1, 3, 5 and 10 existing chats cost 402, 406, 410 and 420 counted rows, so 6.02 to 6.20 budget rows a message.
- **One message per map**: outside the offline catch-up Baileys flushes its buffer about every 100 ms (`Utils/event-buffer.js` about 141-167, **read from source**), so live traffic mostly arrives one message to a map (a reviewer's live reading, **not verified** here). 100 such maps to 30 existing chats cost 800 budget rows, 600 of them counted: 8 a message.
- **A busy map**: 100 messages to 30 chats, 5 of them new, with 5 new contacts and 10 changed push names, cost 705 budget rows, 7.05 a message. New chats and contacts make it dearer than a typical batch, so the table below does not use it.
- **A receipt**: one that raises the status of a message we sent costs 1 counted row and no allowance, and one that raises nothing costs 0 (**measured**, 2026-12-14, `test/ingest/budget.test.ts`). Neither column below includes receipts.

Each decrypted message also writes its Signal session (**inferred**, at least 1 row), which `Sql` does not count yet. A media message without caption has no FTS5 entry, so 2 fewer. A history set of 2,500 messages of the shapes a chat holds cost 13,416 budget rows (5.4 a message) and 129 to 141 ms in local workerd (**measured**, three runs; the edge runs 6 to 9 times slower, **inferred**, so about 1 s).

| Of `ROWS_BUDGET` 70,000 a day | Batched: 100 messages a map to 1 to 10 existing chats | One message per map |
|---|---|---|
| Budget rows a text message | 7.02 to 7.20: 6.02 to 6.20 **measured**, plus 1 Signal session row **inferred** | 9: 8 **measured**, plus 1 Signal session row **inferred** |
| Fixed cost per account at 15 minutes | 384: 4 rows a run, the start and the end write of `sync_state` and the alarm, times 96 (**measured**, 2026-12-14, `test/sync-budget.test.ts`; the plan had guessed 200) | the same |
| Text messages a day, (70,000 - 384) / rows a message, receipts not included | about 9,700 (13,400 to 13,900 if shadow rows turn out unbilled and the allowance of 2 is dropped) | about 7,700 (10,000 without the allowance) |
| First history sync of 2,500 messages (the proposed cap) | about 16,000: 13,416 measured plus 2,500 Signal rows (**inferred**), and its chats and contacts; all history writes stop at 35,000 | the same |
| Pairing | about 1,000: 812 pre-keys (`INITIAL_PREKEY_COUNT`, `Defaults/index.js`) and the creds |

**Gateway CPU** (**measured**). On production, Free plan, 2026-12-14, `cpuTime` from `wrangler tail`: 20 loads of `GET /ui/accounts/<account>` with a QR offered took 5 to 40 ms, median 19 ms, all 200. API requests on the same Worker took 0 to 2 ms, and the `Account` object's `execute` calls 0 ms. In local workerd the page took 1.25 to 1.29 ms warm and 5 to 6 ms on a first load. Drawing the QR was 1.28 ms of that, almost all of it in `uqr`'s `encode`. Everything else, the cookie HMAC included, was 0.020 ms. **Inferred:** the edge runs 6 to 9 times slower than local workerd, so a warm draw costs about 8 to 12 ms there and a cold one more. The spread from 5 to 40 ms is JIT warmth across isolates, not a cost outside the QR. **Not established:** whether a cold start's module evaluation counts in `cpuTime`. The [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) page (2026-11-25) lists startup under its own 1-second limit and does not say. Since then the `Account` object draws each QR once (`AGENTS.md`, "The pairing pages"), and the page takes 0.032 to 0.038 ms warm in local workerd. `spikes/free-tier/gateway-cpu.test.ts` reruns the comparison, and its README gives the edge procedure. After the change the page took 0 to 5 ms, median 1 ms, over 20 loads on production the same day (a second run before the change read 11 to 48 ms, median 25 ms), all 200 with the QR. The one draw showed in the `Account` object instead: its `execute` calls took 0 ms except one of 46 ms.

**Durable Object CPU** (**measured** on production, Free plan, 2026-12-13, `cpuTime` from `wrangler tail`). `GET /internal/handshake` with the pairing-key self-test, 3 of 3: HTTP 200, handshake 276 to 361 ms, `pairingKey: { ok: true, capped: true, ms: 0 }`; the `Account` object used 695, 1,040 and 774 ms of CPU, outcome ok, and the gateway 1 to 2 ms. The same call before the fix, handshake only, used 66 ms. So one key derivation costs about 630 to 975 ms of CPU on the edge against 106 ms in local workerd, and a Durable Object event ran over 1 s of CPU without being stopped: the Workers 10 ms limit does not apply to it. Also measured: `auth.start` by QR 136 ms, `auth.status` 0 to 2 ms. A code pairing derives the key twice (`Socket/socket.js` about 658, `Socket/messages-recv.js` about 1019), so about 1.3 to 2 s of CPU per code pairing (**inferred**). `pairingKey.ms` read 0 because wall time does not advance without I/O; CPU comes from `cpuTime` or `$workers.cpuTimeMs`. Local CPU understated the edge 6 to 9 times, so every CPU budget needs an edge measurement.

**Durable Object CPU of a connection with a queue** (**measured** on production, Free plan, 2026-12-14, `cpuTime` from `wrangler tail`). A 30-second connection for the paired account used 2,962 ms and 3,117 ms of CPU in the `Account` object on two checks when WhatsApp had queued messages for the device, against 199 ms on a check with nothing queued. **Inferred:** the difference is decrypting the queue, so CPU grows with the size of the queue and a sync after a long gap costs more than a quiet one. Still well inside 30 s per event, but the first measurement that a real queue costs seconds, not milliseconds.

**Verdict per feature** (owner decision 4 asks why if anything cannot run on the Free plan).

| Feature | Verdict | What breaks it, and the answer |
|---|---|---|
| Pairing and its page | Fits, with two risks | The page: it measured 5 to 40 ms of gateway CPU on production with a QR, so the `Account` now draws each QR once and keeps the drawing in memory with the offer. That brought the gateway's page to 0 to 5 ms on production, median 1 ms (**measured**), and the object's one draw took 46 ms. The object: the code-pairing key ran about 1 s of CPU on production (**measured**); the 812 pre-keys of a completed pairing are unmeasured, and PR 7b measures them. |
| Sync | Fits, with two risks | Alarms on Free are undocumented (fallback: one Cron Trigger). The CPU and memory of a first history sync are unmeasured. |
| Storing and reading | Fits, bounded | About 7,700 to 9,900 text messages a day per 70,000 budget rows, depending on how the sync groups maps; history only up to a cap; every query and search bounded. |
| Sending text, media download | Fit | Human-paced sends; media fetched from WhatsApp's CDN on each request, with no R2. |
| Media sending | Unknown | See [Later, if asked](#later-if-asked). |
| Several accounts | Fits, with a risk | All accounts share 100,000 rows and 5 GB, each budget a static share: a few ordinary accounts, not 35. |

## The store

PR 5 builds it. It is designed from what Baileys delivers and what the REST endpoints answer, and from nothing else.

### Identity: phone numbers and LIDs

WhatsApp names a person by a LID (`…@lid`) as well as by a phone-number JID (`…@s.whatsapp.net`). What Baileys 7 gives the service (**read from source**):

- A message key has `remoteJid`, plus `remoteJidAlt` (one-to-one) or `participantAlt` (group sender). Both hold the other form of the *sender*, when the stanza carries it (`extractAddressingContext`, `Utils/decode-wa-message.js` about 69-94, 180). On a `fromMe` one-to-one stanza or a broadcast, `remoteJidAlt` may be our own JID; which attribute WhatsApp sends on self-sent stanzas is **unverified**.
- A `Contact` has `id` ("ID either in lid or jid format (preferred)"), `lid` and `phoneNumber` (`Types/Contact.d.ts`).
- `lid-mapping.update` carries one `{ lid, pn }` per emit, from notifications and app state (`Socket/messages-recv.js` about 260, `Utils/chat-utils.js` about 806). History chunks carry `lidPnMappings`.
- Baileys stores every mapping it sees in our key store under type `lid-mapping`: the history list before it emits `messaging-history.set` (`Utils/process-message.js` about 263-268), and the alt of every message that has one (`Socket/messages-recv.js` about 1276-1290). So a device paired with history off still learns mappings from messages.
- `signalRepository.lidMapping` reads that store; all its methods are async. `getPNForLID` reads the store only and returns the phone JID with a device suffix (`pnUser:0@s.whatsapp.net`). `getLIDForPN` asks WhatsApp over USync when the store has no answer (`Signal/lid-mapping.js` about 105-200).

**Proposal: one row per chat from its first write, never merged.** A row's `jid` is the form the chat was first seen in and never changes; `alt_jid` holds the other form once known. Every JID passes through `jidNormalizedUser`. Ingest finds a one-to-one chat's row by, in order: `jid` or `alt_jid` equal to `remoteJid`; the same for `remoteJidAlt`, used only on an incoming one-to-one message, because on others it may be our own JID; and the other form from the mapping Baileys stored. **Built in PR 6:** ingest reads that mapping from `signal_keys` inside its transaction (`storedOtherForm` in `src/wa/auth-store.ts`, one primary-key row per JID, once per call), so the sync needs no async step before it. No match creates the row. A match with a null `alt_jid` gets the other form, when one is known and no other row holds it. Ingest never calls `getLIDForPN`, because a miss there asks WhatsApp. Contacts follow the same rule on `lid` and `pn`. **Built in PR 5, one rule for both:** `findChat`, `ensureChat`, `findContact` and `upsertContact` take the JIDs most trusted first, and when they match two rows the row of the first JID that matches wins; the split is reported and nothing is filled. This follows the order above, where the stanza's own `remoteJid` comes first; a contact's caller passes `Contact.id` first. `contactOfChat` passes the chat's `jid` first. Edits, revokes, reactions and status updates find their chat by the same steps, `jid`, then `alt_jid`, then the stored mapping, and then the message by `(chat_id, wa_id)`. Group, broadcast and newsletter chats keep their own JID.

**Where it fails** (**inferred**). There is no merge, so:

- A chat first seen by LID with no alt and no mapping, later by phone, or the reverse, splits into two rows. A later mapping fills neither; the sync line counts it in `splitChats`.
- An edit, revoke or reaction that names its target in a form no step finds misses. It writes nothing, and the sync line counts it in `unmatchedUpdates`.
- A group sender can appear as LID in one message and as phone in another. `sender_jid` stores each as delivered, so one person shows two senders.
- `contacts.update` uses either form as `id` (`Socket/chats.js` about 921); with no mapping it creates a second contact.

If either counter is not near 0 in PR 7a's soak, a later pull request adds a merge. In exchange there is no merge to specify: no collisions on `UNIQUE (chat_id, wa_id)`, no moved rows, no id a client holds that disappears.

### Tables

	chats
	  id               INTEGER PRIMARY KEY   -- exposed as "chat_<id>"
	  jid              TEXT NOT NULL UNIQUE  -- the form first seen; never changes
	  alt_jid          TEXT UNIQUE           -- the other form of a one-to-one chat, once known
	  kind             TEXT NOT NULL         -- 'dm' | 'group' | 'newsletter' | 'broadcast'
	  name             TEXT                  -- group subject, or Chat.name; a DM's name comes from contacts
	  last_message_at  INTEGER NOT NULL DEFAULT 0  -- ms; set once per chat per batch, never per message
	  unread_count     INTEGER NOT NULL DEFAULT 0
	  archived         INTEGER NOT NULL DEFAULT 0
	  pinned_at        INTEGER
	  muted_until      INTEGER
	  group_meta       TEXT                  -- JSON for groups: subject, description, owner, addressingMode,
	                                         -- participants [{ jid, altJid, admin }]; one row per group change
	  updated_at       INTEGER NOT NULL
	INDEX chats_recent ON chats (last_message_at, id)

	messages
	  id               INTEGER PRIMARY KEY   -- time-ordered: ts in seconds × 1,000,000 + n; exposed as "msg_<id>"; the FTS5 rowid
	  chat_id          INTEGER NOT NULL      -- chats.id
	  wa_id            TEXT NOT NULL         -- key.id
	  from_me          INTEGER NOT NULL
	  sender_jid       TEXT                  -- key.participant in groups, as delivered; null when from_me
	  ts               INTEGER NOT NULL      -- messageTimestamp, ms
	  kind             TEXT NOT NULL         -- text | image | video | audio | document | sticker | location | contact | poll | other
	  text             TEXT                  -- conversation, extendedTextMessage.text, or a caption
	  quoted_wa_id     TEXT                  -- contextInfo.stanzaId
	  media_mime       TEXT
	  media_size       INTEGER
	  media_name       TEXT
	  status           INTEGER               -- Baileys' WAMessageStatus; on others' messages only READ
	  reactions        TEXT                  -- JSON, Baileys' reaction list
	  edited_at        INTEGER
	  revoked_at       INTEGER
	  source           TEXT NOT NULL         -- 'live' | 'history'
	  raw              BLOB                  -- proto.WebMessageInfo, encoded, thumbnails removed (proposal)
	  UNIQUE (chat_id, wa_id)
	INDEX messages_chat ON messages (chat_id)  -- holds the rowid, so it serves (chat_id, id) order
	VIRTUAL TABLE messages_fts USING fts5(text, chat_id, content='', contentless_delete=1,
	                                      tokenize='unicode61 remove_diacritics 2')
	                                      -- chat_id is indexed as a word, so a search in one chat reads only that chat's matches;
	                                      -- contentless: an entry's rowid is the message id, and it is deleted by rowid alone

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

**Time-ordered message ids** (**built**, PR 5). History arrives newest first, so insertion order is not time order. The id is the message time in seconds × 1,000,000 plus `n`, the number after the highest one used in that second, found with one ranged read of the primary key (the plan said "lowest free", which one read cannot find after a delete). Two limits, each pinned by a test in `test/store/messages.test.ts` (**measured**, 2026-12-14): an id is reused when the newest message of a second is deleted and another message stamped that second is stored afterwards, because the next id is the highest stored in the second plus one, so a client holding the deleted id would read the new message; and id order is time order only to the second, because WhatsApp timestamps have none smaller: inside one second ids follow arrival, so history written newest first gets them in reverse. Avoiding the reuse needs a record of the highest id ever used per second, which is a row written per message or a tombstone, so it stays. Ids stay below 2^53 until about 2255; a time outside that range is clamped to its end, so a garbage timestamp still gets an id. Times reach the store in milliseconds as the branded `EpochMs`, made from Baileys' seconds (a number or a `Long`) only by `waTimestampMs` in `src/store/ids.ts`, which takes the receive time when the message has no `messageTimestamp`, cuts a time to the receive time plus one hour (a value already in milliseconds read as seconds was the year 55840, and its chat sorted first for good), and reads a plain `{ low, high }` through Baileys' `toNumber`: an unconverted value once gave an id in 1970. If `n` would pass 999,999, the message takes the next second's slot. An integral number bound into an `INTEGER PRIMARY KEY` stores as an integer (**measured**: `typeof(id)` is `integer`).

**What a cursor guarantees.** A walk sees every row that existed when it started, once. A late offline delivery or a history message lands inside pages already read, and that walk misses it. The plan accepts this limit; an insertion-order cursor is the fix if a client needs one.

**Indexes.** `UNIQUE (chat_id, wa_id)` dedupes a repeated message and finds an update's target by key. `messages_chat` serves a chat's page; `chats_recent` serves `GET /chats`. Each index costs one counted row per insert (**measured**); moving an indexed value costs one more row, so a chat update that raises `last_message_at` writes 2 (**measured**). `chats_recent` holds `last_message_at` and `id` and not `kind`, so `GET /chats?kind=group` walks chats newest first and skips the others: a page of 50 reads rows until it has 50 of that kind (1,000 rows in a test with no group among 1,000 chats, **measured**), which stays small while an account has a few thousand chats.

**Cursors.** Opaque base64url of the last row's sort key.

| List | Order | Sort key and cursor |
|---|---|---|
| `GET /chats` | newest activity first | `(last_message_at, id)` on `chats_recent` |
| `GET /chats/:chat/messages` | newest first | `id` on `messages_chat` |
| `POST /messages/search` | newest first | `rowid` of `messages_fts` |
| `GET /contacts` | oldest stored first | `id` (no extra index; sorting by name would cost a row per contact write) |

**The raw payload** (**proposal**: keep it, protobuf-encoded, `jpegThumbnail` removed; [decision 6](#decisions-for-you) has the numbers). Columns hold what an endpoint filters, sorts or lists. `raw` holds the whole message: media download needs its media key and path, Baileys' `getMessage` socket option must return stored messages for retry receipts and poll decryption, and WhatsApp does not send a message twice. It costs storage, not rows. The store takes `raw` as bytes and never encodes. **Found by running it** (**measured**, 2026-12-14, Workers test pool, local workerd 1.20261123.1): `proto.WebMessageInfo.encode(...).finish()` throws `The value of "length" is out of range` for any message with a string of 40 characters or more, because this workerd's `Buffer.prototype.utf8Write(string, offset)` defaults the length to the whole buffer, and protobufjs calls it that way. Whether Cloudflare's edge has the same bug is **not verified**, and so is the guess that Baileys could not send a long text there (**inferred** from local workerd only). `src/wa/buffer-shim.ts` fixes it. The edge has the bug too (**measured** on a Preview, 2026-12-14, `protobufLongString` `ok: false`, 3 of 3), so the `Account` constructor installs the shim before anything can encode (PR 6), and `GET /internal/handshake` reports `protobufLongString: { ok, error? }`, one encode of a 40-character text, which reads `ok: true` once the shim is on (in the pool; the edge is **inferred**, read it on the next Preview).

**Storage.** The plan assumes 1 GB per object, the lower documented figure. **Measured** (2026-12-14, 1,000 messages built with Baileys `proto` in the shapes a chat holds: 58% plain text, 12% replies, 14% photos, 6% voice notes, 4% video, 3% documents, 3% stickers, thumbnails removed): through ingest, 287 bytes a message without `raw`, 683 with it, of which the encoded payload is 360, and 569 with `raw` kept only for media, polls and our own messages (`test/store/storage.test.ts` asserts all three). At 10,000 messages a day an account reaches 1 GB in 157 days with `raw`, 189 with the narrower rule and 374 without; at 1,000 a day, in 4.3 years with `raw`. Under a year moves store upkeep out of [Later, if asked](#later-if-asked): it becomes a follow-up to schedule before an account nears 1 GB, and a trim of old `raw` (the largest part) is the first thing it would do.

**Not stored** (**proposal**). Presence, calls, labels, the blocklist, per-member group receipts, poll votes, and status updates (`status@broadcast`), which are numerous and served by no endpoint.

### Baileys exports the store uses

Ingest calls these Baileys `7.0.0-rc14` exports and parses no message or JID shapes itself. The audit ran each on `workerd` unless marked.

- JIDs: `jidNormalizedUser`, `jidDecode`, `jidEncode`, `areJidsSameUser`, `S_WHATSAPP_NET`, `isJidGroup`, `isLidUser`, `isPnUser`, `isJidStatusBroadcast`, `isJidNewsletter`. `isJidUser` no longer exists in rc14.
- Content: `normalizeMessageContent`, `extractMessageContent`, `getContentType` give `kind`, `text` and the media columns; `toNumber` reads a `Long` timestamp.
- Updates: `updateMessageWithReaction` for `reactions`; `updateMessageWithReceipt` and `updateMessageWithPollUpdate` if receipts or votes are ever stored.
- Polls and events: `getAggregateVotesInPollMessage`, `getAggregateResponsesInEventMessage`, `decryptPollVote`. Baileys decrypts a vote only when `getMessage` returns the poll, so the store serves `raw` to it.
- Identity: the mappings `signalRepository.lidMapping` writes, read by ingest from the same table (`storedOtherForm`; a test stores them through Baileys' own `LIDMappingStore` and reads them back). The store never calls Baileys.
- Ran in the Workers test pool in PR 5, through the store's tests and fixtures: `jidNormalizedUser` (it drops the device and turns an invalid JID into `''`), `isLidUser`, `isPnUser`, `isJidGroup`, `isJidNewsletter`, `isJidBroadcast`, `getContentType`, `extractMessageContent`, `toNumber`, `proto.Reaction` (the store keeps reactions as `proto.IReaction[]`, times as numbers), `proto.WebMessageInfo.Status` (the type of `status`), and `proto.WebMessageInfo.encode` and `decode` once the buffer shim is on. `waTimestampMs` reads a `Long` itself, because `toNumber`'s parameter names another `Long` class than `proto`'s, which oxlint refuses.
- Ran in the Workers test pool in PR 6, through ingest's tests: `getChatId` (the chat of a key: the participant for a broadcast list's message, a throw for a key with no `remoteJid`), `isRealMessage` (false for a protocol message, a reaction, a stub with no content, and a message whose content a revoke emptied), `shouldIncrementChatUnread`, `getKeyAuthor`, `updateMessageWithReaction` (it sets the text of the reaction it is given, so ingest passes a copy; a removal is a reaction with empty text), `WAMessageStubType`, `isJidStatusBroadcast`, and `toNumber` on a `Long`, a number and a plain `{ low, high }` (which it reads as `low` alone, enough for seconds). Not used: `updateMessageWithReceipt` (ingest stores the status a receipt brings, not the list), `updateMessageWithPollUpdate`, and the poll and event helpers. Baileys has no mapping from its content type to the store's kinds, so `KIND_OF` is custom (`AGENTS.md`, "Kept custom").
- History: Baileys itself runs `downloadAndProcessHistorySyncNotification` and `processHistoryMessage` and emits `messaging-history.set`.
- The raw payload: `proto.WebMessageInfo.encode` and `decode`; encoding needs `src/wa/buffer-shim.ts` in local workerd and on the edge (**measured** on a Preview, 2026-12-14; see [Tables](#tables)).

### Lessons carried from the port

`AGENTS.md` ("Cloudflare Workers and Durable Objects") keeps the SQLite limits that bind every query here: at most 100 bound values (build every `IN` list with `inList` from `src/db/sql.ts`), at most 5 compound terms, numbers bind as `REAL`, expression columns need an alias. Two porting lessons stay too: one limited query per chat read 900 rows where one query over several chats read 180,008, so measure rows read before merging queries; and a default page size needs a test with more rows than the default.

### The daily write budget

**Proposal.** One SQL wrapper, `Sql` in `src/db/sql.ts`, is the only caller of `ctx.storage.sql.exec` for `AuthStore`, the store and `sync_state`. It charges the budget with `rowsWritten` from every cursor after the cursor is consumed, plus 2 for each FTS5 entry written as an allowance for shadow rows, plus 1 for each `setAlarm()`. **Built in PR 5:** `Sql` counts rows read, rows written and the FTS5 allowance, `AuthStore` and the store run through it, and `test/sql-guard.test.ts` fails on any other file in `src/` that calls `storage.sql.exec` or `transactionSync`. The budget limit, `ROWS_BUDGET`, the stop and `sync_state` are PR 7a's. The day's total lives in memory during a run and in `sync_state` (`budget_day`, `budget_rows`) after it, written with the run's own `sync_state` update, so the count costs no extra row. A long run also writes it every 1,000 rows.

- `ROWS_BUDGET`, a deploy variable, is each account's share of the 100,000. Default 70,000 (**guessed**), leaving 30,000 for what the count misses.
- The share is static: each account counts only its own rows, and no counter spans accounts. With N accounts the operator sets 70,000 / N by hand. A quiet account's share is not lent to a busy one, and a wrong setting lets the accounts together pass 100,000.
- Before a sync connects, and before a send, it checks the budget. With fewer than 2,000 rows left (**guessed** reserve) it does not connect, because it would receive messages, send their receipts, and fail to store them. The run records `skipped`, fails with code `budget`, and sets the next alarm to 00:05 UTC.
- During a run, history writes stop at half the budget. At `ROWS_BUDGET` the run closes the socket and ends with `ended: 'budget'`. Events already emitted are still written, inside the reserve. Messages still queued have had no receipt and come next time (**inferred**).
- A message's FTS5 row is inserted only when its `INSERT … ON CONFLICT DO NOTHING` changed a row, so a repeated event writes 0 rows.
- The sync's log line carries `rowsWritten`, `budgetRows` and `budgetLimit`; a run ended by the budget logs at warning level.

Counted: everything through `Sql`, including history chats and contacts, Baileys' `lid-mapping` and Signal key writes, pre-key top-ups (`Socket/socket.js` about 409-425), and the auth deletes at logout. Missed: shadow rows beyond the allowance, up to 1,000 rows of a run cut before it saved its total, and every other account's rows. PR 7a compares the dashboard with the logged total.

## Ingest

PR 6 builds the mapping as pure functions from a Baileys event map to row writes, tested with constructed events. Nothing in it opens a socket. Where an event comes from is **read from source** (`Utils/process-message.js`, `Socket/chats.js`, `Socket/messages-recv.js`).

| Event | Write |
|---|---|
| `messages.upsert` (`notify` or `append`) | Written before the updates of the same map. One `messages` row per message, inserted on `(chat_id, wa_id)`, plus its FTS5 entry when it has text and the insert changed a row. The chat is found or created as in [Identity](#identity-phone-numbers-and-lids). Protocol and reaction messages are not stored as rows: Baileys emits each again as `messages.update` or `messages.reaction` (`process-message.js` about 298, 364, 416). |
| `chats.update` | Folded into one write per chat per map (`updateChat`; the store's `chats_recent` makes a moved `last_message_at` 2 rows). **Corrected in PR 6:** the first plan added each positive `unreadCount` to the stored count, so the same map written twice counted twice, and Baileys' buffer merges the counts lossily (`concatChats` adds a later 0 or more to an earlier positive one, and lowers a count when a message in the same batch is marked READ; `Utils/event-buffer.js` about 435, 525-540, 607-619). Ingest counts unread itself instead: +1 for each new incoming message it stores that Baileys counts as unread (`shouldIncrementChatUnread`, and not already READ), and -1 for each READ from another device (below), both folded into the chat's one update, so a replay adds nothing. From the update, `unreadCount` 0 sets 0 (Baileys only delivers a 0 when nothing positive came before it in the batch), -1 (marked unread on the phone, `Utils/chat-utils.js` about 711) sets at least 1, and a positive count is ignored. `unread_count` is approximate, and the API says so. `conversationTimestamp` raises `last_message_at`. Name, archive, pin and mute are set, guarded. A chat that is not stored is not created by an update (`unknownChats`). |
| `chats.upsert`, history chats | The chat row, created if missing, found by `id` and by the conversation's `pnJid` and `lidJid`; a history chat's `unreadCount` is absolute. |
| `chats.delete` | `deleteChat`: the chat row, its messages and their FTS5 entries, in one transaction. |
| `messages.update`: `editedMessage` / REVOKE stub | `text` and `edited_at`, FTS5 entry replaced / `revoked_at` set, `text` cleared, FTS5 entry deleted. An edit of a revoked message, or one no newer than the stored edit, writes nothing, because history delivers out of order. **Built in PR 6, the carried note on order:** within a map the message is written first, whatever the order Baileys gave. Across maps the store keeps no tombstone, and ingest records none: an edit, revoke, status, reaction or receipt whose message (or chat) is not stored is counted in `unmatchedUpdates` and lost, and a message that arrives later keeps its original text. A tombstone would cost a row for every message that is never edited, and the updates that miss are mostly the right miss (a revoke of a message beyond the history cap). The sync's soak reads `unmatchedUpdates`; if it is not near 0 for a real reason, a later change adds a held-updates table. |
| `messages.update` with `status` | `status` on a stored row with `from_me = 1`, guarded so only a higher value writes; this covers one-to-one chats. PLAYED (5) is above READ (4), and every rule below that says READ means READ or PLAYED (a voice note played was read). A played receipt raises our voice note to PLAYED in a one-to-one chat only: in a group Baileys folds every receipt but delivery into `readTimestamp` (`messages-recv.js` about 1188), so our voice note in a group stops at READ (see [What ingest does not settle](#what-ingest-does-not-settle)). READ on a stored row with `from_me = 0` means it was read on another of the owner's devices: it sets the row's `status` to READ and, only when that changed the row, lowers the chat's `unread_count` by 1, floored at 0, folded into the chat's one update (**proposal**), so a repeat lowers nothing. The rule reads the stored row's `from_me`, not the key's, which is unreliable (`messages-recv.js` about 1166). Whether the phone also sends app-state `markChatAsRead` is **unverified**. |
| `message-receipt.update` | Group receipts arrive only here, one per participant (`messages-recv.js` about 1185-1196). It also fires when our own device reads someone else's group message. A `receiptTimestamp` raises a stored `from_me = 1` row's `status` to `DELIVERY_ACK`, a `readTimestamp` to `READ`, guarded: a sent group message advances when its first member receives or reads it. On a `from_me = 0` row, a read whose `userJid` is our own does what READ does above. |
| `messages.reaction` | `reactions` on the target, through `updateMessageWithReaction`. |
| `messages.delete` | `{ keys }`: those rows and FTS5 entries. `{ jid, all: true }`: every message of that chat and its FTS5 entries; the chat row stays. |
| `contacts.upsert`, `contacts.update` | The contact row, found as in [Identity](#identity-phone-numbers-and-lids), guarded so an unchanged contact writes 0 rows (**measured**). A contact with no name (a picture change, a group, the status broadcast) is skipped, and a contact that carries both forms teaches the call the pair. Baileys emits one `contacts.update` for every message with a push name, so a push name costs 1 row when it changes and nothing otherwise. |
| `groups.upsert`, `groups.update`, `group-participants.update` | `group_meta` and `name` on the group's chat row: one row per change, folded with the other changes of the map. `groups.upsert` creates the chat. A `groups.update` of a group with no stored description sets only the name, since a half description would claim no participants, and a participant change for such a group is skipped. A group that is not stored at all is dropped and counted (`unknownChats`). |
| `lid-mapping.update` | `fillChatJids` and `fillContactJids`: fill `alt_jid` and the contact's missing form on a row that has either form, never create a row, and report a mapping whose two forms are two rows as `split` with nothing filled. |
| `messaging-history.set` | Mappings, contacts and chats first, then messages newest first, within the history cap and the budget, `source = 'history'`. A message whose key also came in `messages.upsert` on this connection is stored as live, outside the cap and the stop: the buffer moves a live message into a pending history set that holds its key (`Utils/event-buffer.js` about 414), and WhatsApp sends it once. The cap counts new rows only, so a message already stored costs none of it; both stops are checked before each message, so the budget overshoots by at most one message, and every message after the stop is counted in `historySkipped`. A history message adds no unread. |
| `presence.update`, `call`, `labels.*`, `blocklist.*`, `newsletter.*` | Ignored. |

Every write is idempotent. The same event map written twice leaves the same rows and writes 0 rows the second time, so a sync cut by a deploy converges on the next run. The store's functions keep `messages_fts` in step with `messages` (the chat id included, and every delete removes its entries), so ingest never writes to the index; each returns whether it changed a row and whether the JIDs it was given matched two rows, which are the counts ingest sums into `splitChats` and `unmatchedUpdates`.

**Built in PR 6** (`src/ingest/`, rules in `AGENTS.md`, "Ingest"). `ingest(sql, events, options): IngestResult` is synchronous, never throws, and runs each item in a savepoint. A handler returns its outcome and queues its chat changes, and both count only after its savepoint commits, so a malformed item is counted (`failures`, `firstFailure`), leaves nothing behind, and the rest of the map is written. `events` is `Partial<BaileysEventMap>`. `options` is `receivedAt` (ms), `me` (our own JIDs), `emitted` (the notes of `tapEmitted`, below) and `history` (`{ messages, rows }` still allowed). `IngestResult` has `events`, `messagesStored`, `historyStored`, `historySkipped`, `historyStopped`, `skipped`, `unmatchedUpdates`, `unknownChats`, `splitChats`, `splitContacts`, `failures`, `firstFailure`, `newestMessageAt` and `rowsWritten`. The sync reads `historyStored` to keep the cap, `rowsWritten` for the budget, and `newestMessageAt` for `sync_state`; the first-sync done rule reads `messaging-history.status` and `creds.update` itself, which ingest does not store.

**The time of a message comes from a tap, not from the map** (**measured**, 2026-12-14, `test/ingest/buffer.test.ts`, Baileys' own `makeEventBuffer`). The buffer merges a `messages.update` into a pending message with `Object.assign` (`Utils/event-buffer.js` about 425-438). A receipt carries `messageTimestamp` (`Socket/messages-recv.js` about 1199), and so does an edit (`Utils/process-message.js` about 364-378). In one flush, which during the offline catch-up covers up to 30 s, a sent message took its delivery receipt's time, an incoming one the time it was read on the phone, and an edited one the edit's time with `edited_at` null. Message ids are time-ordered and `last_message_at` derives from these times, so the order could not be repaired later. Nothing in the merged message keeps the original time. `tapEmitted(sock.ev)` (`src/wa/emitted.ts`) wraps `ev.emit`, which every socket layer calls on the one buffer object, and notes per message id the first `messageTimestamp` emitted, the newest edit's time, the highest status emitted, and whether the message came live. Ingest takes the noted time over the merged one, sets `edited_at` from the noted edit, and falls back to the merged time for a message the tap did not see. Two updates of one key merge the same way, so the last one's fields win (**measured**, the same file): an edit then a receipt in one flush gave the edit the receipt's time, which as `edited_at` would have dropped a real later edit, and READ then DELIVERY_ACK stored DELIVERY_ACK. Ingest takes `edited_at` from the tap for a stored message too, and the higher of the noted and the merged status for a stored, a pending and a history message. The other merged fields ingest reads were checked against the buffer the same day: reactions merge per author through `updateMessageWithReaction`, group receipts per member through `updateMessageWithReceipt`, which keeps both a delivery and a read time, contacts' names keep the last one emitted, an edit's text and a revoke follow the last update, and Baileys decrypts messages one at a time under `messageMutex` (`Socket/messages-recv.js` about 1293), so the last edit or reaction emitted is the newest unless WhatsApp sent them out of order (**inferred**).

**Corrections to the table above, made while building it:** (1) unread counts come from the messages ingest stores and not from the positive `unreadCount` of `chats.update`, which was not idempotent and merges lossily; an absolute count from a history chat or `chats.upsert` wins over the additions of the same map. (2) A `chats.update` or `groups.update` for a chat that is not stored is dropped and counted in `unknownChats`, not created, because an app-state update can name any chat on the phone and a row would cost 4 for a chat with no message. (3) A status other than READ or PLAYED on a message that is not ours is not stored. (4) `splitContacts` and `unknownChats` join the sync result.

### What ingest does not settle

Each item says where it is settled, or that it is accepted. Each is **read from source** in Baileys 7.0.0-rc14 on 2026-12-14, or **measured** where it names a test.

- **A `chats.update` for a chat with no stored message is dropped for good**, not deferred. Archive, pin, mute and marked unread for such a chat are lost, and counted in `unknownChats`. Until history is on, that is every chat that has been quiet since pairing. Settled in PR 7b, where history creates the chats; accepted until then.
- **A revoke merged into its own message leaves no trace**, not even a placeholder. The buffer replaces the message's content and its key with the revoke's (`Utils/event-buffer.js` about 431, `Utils/process-message.js` about 299-305), so ingest sees a message with no content under another id and counts it in `skipped` (**measured**, `test/ingest/buffer.test.ts`). Accepted: a message deleted for everyone in the same flush is not kept.
- **`pinned` may hold two units.** It arrives in seconds from history and in milliseconds from app state (**inferred** from Baileys' sources, not seen on a device), and ingest stores what arrives. PR 7a reads the app-state unit on a live connection; PR 7b, which turns history on, reads the other and converts one side before it writes history chats.
- **A replayed map that holds a message and its delete is not idempotent.** The first run stores and deletes; a replay stores the message again and deletes it again, which writes rows each time. Accepted: a replay happens only after a deploy cuts a run, and the end state is the same.
- **A `messages.update` that carries a new `message`** (a media re-upload, `Socket/messages-send.js` about 1050) is skipped, so `raw` keeps the old media path and a download of that message may fail. Settled in PR 10, which can ask for the media again.
- **`raw` drops `remoteJidAlt`, `participantAlt` and `addressingMode`**, which Baileys adds to the decoded key and the proto has no field for. Accepted: `getMessage` and media download do not need them, and the chat row keeps the other form.
- **Most groups never get `group_meta`.** `groups.upsert` fires only when a group is created or joined, and a `groups.update` for a group with no stored description sets only the name. **Not settled by PR 8**, whose commands only read: `chats.get` returns `group: null` for such a group, and its name from the chat. Fetching the metadata on demand (`groupMetadata`) needs a connection, so it waits for PR 7c and a `fetch` command.
- **An unread 0 for one JID form can erase a count added under the other form in the same map**, when the chat's two forms are two rows (a split). Accepted while `splitChats` stays near 0 in PR 7a's soak.
- **Times and statuses need the tap, and nothing checks that it is installed.** A map ingested without `emitted`, or with an empty map, which compiles, silently stores merged times and statuses. Settled in PR 7a, whose sync test must fail when the tap is left out.
- **The tap is keyed by message id alone.** Two messages with the same id in different chats share one entry, so one can take the other's time, edit time or status (rare: ids are random). Keying by chat would split one message that is seen under its phone-number chat and its LID chat. The tap is never cleared and grows by one entry per message for the life of the socket (about 100 to 150 bytes each, **inferred**). Accepted for PR 7a's short syncs; PR 7b, whose first sync may hold tens of thousands of messages, measures it and clears entries after their map commits if it must.
- **A played receipt in a group never raises our voice note to PLAYED.** Baileys emits every group receipt but delivery as `readTimestamp` (`Socket/messages-recv.js` about 1188), so the voice note stops at READ; only a one-to-one chat delivers PLAYED. Accepted: it needs a change in Baileys.
- **A live message absorbed into a history set adds no unread when the same set carries its chat.** The chat's absolute `unreadCount` wins over the additions of the same map (**inferred** from the code; whether the phone's count already includes that message is not known). Settled in PR 7b, which turns history on and can compare the stored count with the phone's.
- **`failures` hides programming errors.** If a chat's pending update throws in the final flush, that chat's name, unread and `last_message_at` are lost while its messages stay, and only `failures` and `firstFailure` show it. Settled in PR 7a, whose `sync` line logs both at error level when `failures` is above 0.

## Sync

PR 7a builds the scheduled and on-demand sync, PR 7b history and the first sync, PR 7c connections for commands. All write through ingest from the first run.

### Lifecycle

1. One idempotent `ensureScheduled()` makes the alarm match the stored state: a paired account has an alarm at `next_sync_at`, any other account none, so an unpaired, pairing or revoked account never connects on its own. It runs after pairing completes, at the end of every run, after `auth.logout`, before every command, and in the `Account` constructor inside `ctx.blockConcurrencyWhile`, one call at a time, and writes only when `getAlarm()` differs. A pending alarm that is already due and is the one `next_sync_at` names is left alone to fire, so a request that arrives between the due time and the delivery (a client polling `GET /status`) cannot postpone the sync. It never sets an alarm at or before now (`alarmAt` moves such a due time to now plus the backoff, for an account with no alarm or one the state does not name), so a fire that cannot record itself cannot fire again at once. Inside `alarm()` `getAlarm()` reads null, and the constructor of an object woken by its alarm reads the pending time (**measured** in the Workers test pool with `runDurableObjectAlarm`, 2026-12-14; the edge is **inferred** to match). An account paired before PR 7a is scheduled by its first request after the deploy (**inferred**).
2. The alarm runs one sync, which connects, writes as events arrive, disconnects when the done rule holds, and sets the next alarm from its outcome.
3. The `sync` command runs the same sync on demand. A `sync` call during a running sync joins it (**proposal**).
4. With PR 7b, the connection that pairing opens becomes the first sync. `SETTLE_MS` and the 30-second settle timer in `src/wa/connection.ts` go away.
5. A deploy, runtime update or placement move ends a running sync with no shutdown hook (**documented**). The next run records `interrupted` and converges.

A thrown alarm is retried up to 6 times (**documented**). The handler throws only when the next alarm could not be set: the fired alarm is spent, so that retry is then the only thing that wakes the object. Every other error is the run's, which records it and sets the next alarm.

**Known limit: a failing `alarm()`.** Each of Cloudflare's retries runs `alarm()` again, so each runs a full sync (a connection, up to 60 s, and its rows) before it tries to set the alarm again. After the last retry the account has no alarm until a request reaches the object, and an unattended account may never get one: it stops syncing with no line after the last `alarm` line. The fallback worth planning is one Cron Trigger (Free allows 5) whose `scheduled` handler wakes each paired account with a call that runs `ensureScheduled` and nothing else, so a lost alarm is back within one cron period. It is decided with PR 7a's first Live check, which already names a Cron Trigger as the fallback if alarms do not fire on Free; if alarms do fire, it is decided before a second account is added.

**The interval** (**proposal**): `SYNC_INTERVAL_MINUTES` in `wrangler.jsonc` `vars` and `previews.vars`, default `"15"`, parsed only by `syncIntervalMs(env)` in `src/wa/sync-interval.ts` (an integer from 1 to 1440; otherwise 15, and the sync line carries `intervalFallback: true`).

### When a sync is done

What Baileys does (**read from source**):

- Baileys asks once for an offline batch of 100 (`Socket/socket.js` about 805-811). Whether the server sends the rest of a longer queue unprompted is **unverified**.
- When the server has sent the queue, Baileys emits `connection.update` with `receivedPendingNotifications: true` (about 832-840): the server finished sending, not Baileys processing. Queued stanzas are processed afterwards, ten at a time, until the socket closes (`Utils/offline-node-processor.js`).
- A paired device buffers from the start: when `creds.me` is set, Baileys calls `ev.buffer()` on connect (`Socket/socket.js` about 821-828), flushes when the flag arrives (about 835-837), and buffers again at once (`Socket/chats.js` about 1072-1076). On a reconnection (`creds.accountSyncCounter > 0`) or with history off, it flushes at once. On the first connection after pairing it holds the buffer until the first history chunk has been processed and the app-state sync is done, then flushes and emits `creds.update` with a new `accountSyncCounter` (`Socket/chats.js` about 991-1004); with no history notification in 20 s it flushes the same way (about 1099-1110). The buffer also flushes itself 30 s after buffering starts, a timer that further `ev.buffer()` calls do not reset (`BUFFER_TIMEOUT_MS`, `Utils/event-buffer.js` about 34-53). A device paired while history was off kept `accountSyncCounter` at 0 (`Socket/chats.js` about 1080-1084), so once PR 7b turns history on, its next connection buffers for 20 s waiting for history that will not come.
- `messaging-history.status` with `INITIAL_BOOTSTRAP` complete is emitted when the first bootstrap chunk arrives (`Socket/chats.js` about 937-945), before the RECENT chunks and before the flush. RECENT ends with `complete` at progress 100, or with `paused` 120 s after the last RECENT chunk (`HISTORY_SYNC_PAUSED_TIMEOUT_MS`).
- Baileys sends the receipt for a message (`Socket/messages-recv.js` about 1417) before it emits the message through a buffered function (about 1432). `end()` destroys the buffer without flushing it (`Socket/socket.js` about 472-507, `Utils/event-buffer.js` about 173-191). **Inferred:** a close, deploy or eviction in that window loses a message that WhatsApp counts as delivered.
- **Measured, the flag arrives about 10 ms after the open; the first build never saw it.** Four scheduled production runs in a row of be78467 (2026-12-14) got it. The three with lines: `flagMs` 10, 0 and 11; `ib.offline_preview` 34 to 168 ms before the open with `attrs.count` 24, 16 and 19 (`message` 1, 3, 1; `notification` 21, 11, 16; `status` 1 each; `receipt`, `appdata`, `call` 0); `ib.offline` 0 to 11 ms after the open with `attrs.count` 23, 15 and 18, one less than the preview each time; every `messages.upsert` `append`. Before that, three production alarm runs of the code of #23 and #24 never saw `receivedPendingNotifications`. The third run's line: `ended: "deadline"`, `durationMs` 60,000, `counters` `{ events: 11, messagesStored: 3, skipped: 1, failures: 0, rowsWritten: 53 }`, `drain` `{ flagMs: null, maps: 7, lastMapMs: 58400, lastBufferingMs: 58519, buffering: false, mapEvents: { "creds.update": 3, "connection.update": 2, "chats.update": 2, "messages.upsert": 2, "message-receipt.update": 1, "contacts.update": 1 } }`, connect `openMs` 1,231, object CPU 366 ms. Everything arrived within about 1.6 s of the open, then 58 s of silence, and no flag map reached `ev.process` (`mapEvents` has only the two `connection.update` maps of the connect and the open). Baileys emits the flag only from `CB:ib,,offline` (`Socket/socket.js` 832-840), which its frame decoder dispatches on an `ib` stanza's first child only (about 459-465); whatsmeow, another client, reads every child of an `ib` and never sends `offline_batch`. Why the first build never saw the flag is **unexplained** ([Built in PR 7a](#built-in-pr-7a), "Known limits").
- With the flag Baileys' sync state leaves `Connecting`; with history off it goes to `Online` at once (`Socket/chats.js` about 1067-1084). Without the flag it stays `Connecting` (about 1067). With history off that withholds only its own `buffer()` and the `flush()` on the next macrotask; app-state patches from `server_sync` notifications are fetched whatever the state (`Socket/messages-recv.js` about 831). **Read from source**; once PR 7b turns history on, the initial history and app-state sync wait for that transition and so for the flag.

**The rule** (**proposal**, **guessed** numbers, replaced by PR 7a's measurements):

- Activity is an event map from `ev.process`. While Baileys buffers no map arrives, so silence is not idleness. A sync is done when the flag has arrived, `ev.isBuffering()` is false, and no activity map has arrived for 2 s. A hard deadline of 60 s from the start ends it anyway. **Changed after production:** a run the flag has not reached ends after 5 s of the same quiet (see [Built in PR 7a](#built-in-pr-7a)). **Measured** (2026-12-14): four production runs with the flag ended `drained` in 3.1 to 3.8 s.
- The first sync after pairing (PR 7b) is done when `messaging-history.status` has arrived with `syncType` RECENT (`complete` or `paused`), the `creds.update` that sets `accountSyncCounter` has arrived, and the quiet rule above holds. The deadline is 5 minutes, above the 120 s pause timer. When no RECENT chunk arrives (no history notification in 20 s, only INITIAL_BOOTSTRAP, the phone offline) or the app-state sync throws so `accountSyncCounter` is never set, the rule never holds: the sync runs to the 5-minute deadline and records `partial`. `partial` there means the next sync is an ordinary one with the 60 s deadline, which first buffers 20 s if `accountSyncCounter` is still 0; history that never came returns only through backfill.
- Closing: the sync calls `ev.flush()`, waits for ingest to commit that map, then calls `end()`. That removes the destroyed-buffer loss for events already processed; a message whose decryption is still running when the socket closes stays at risk.

`WaSocket` in `src/wa/socket-options.ts` grows Baileys' `ev.process(handler)`, `ev.flush()` and `ev.isBuffering()` (`Utils/event-buffer.d.ts`). The same map feeds ingest.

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
	  running_trigger        TEXT 'alarm' | 'command' ('pairing' joins with PR 7b, 'connect' with PR 7c)
	  next_sync_at           INTEGER ms; null when not paired
	  newest_message_at      INTEGER ms
	  budget_day             TEXT, UTC date
	  budget_rows            INTEGER

Each outcome (**proposal**):

| Outcome | When | `consecutive_failures` | Next alarm |
|---|---|---|---|
| `ok` | The done rule, before the deadline | reset to 0 | now + interval |
| `partial` | Deadline or budget first | unchanged | now + interval, or 00:05 UTC after the budget |
| `failed` | No socket, no `open` within `CONNECT_WAIT_MS`, or WhatsApp closed first (not logged out) | +1 | now + interval × 2^(failures − 1) after the increment, capped at 6 hours: the first failure retries after one interval |
| `failed`, revoked | A `loggedOut` close; the session moves to `revoked` | unchanged | cleared |
| `cancelled` | `auth.logout` ended the run | unchanged | cleared |
| `skipped` | Less than `RESERVE_ROWS` of the day's budget left; never connects. A second identical skip writes nothing | unchanged | 00:05 UTC |
| `interrupted` | `running_since` is set at startup: the run died with the old instance | +1, and `interrupted_runs` +1 | now + interval × 2^(failures − 1), as `failed` |

**Corrected in PR 7a:** the first plan wrote `2^failures`, which read after the increment made the first retry two intervals away. `backoffMs` in `src/wa/sync-state.ts` waits one interval after the first failure and doubles from there.

`sync` on an unpaired, pairing or revoked account fails with `conflict` without connecting and writes no row: the `sync` line (and, for a command, the `command` line) is its only record, so a caller retrying a refusal spends nothing of the budget. A logout during a run records `cancelled`, and waiting callers get `conflict`. One alarm per object (**documented**): the sync owns it, and later scheduled work shares it through stored due times.

### What `sync` returns

**As built in PR 7a.** The main caller is an AI agent, so the top level holds what it acts on and the diagnostic counters are nested, as on the `sync` line:

	SyncResult
	  outcome           'ok' | 'partial'
	  ended             'drained' | 'deadline' | 'budget'
	  joined            boolean    (this call joined a run already in flight)
	  messagesStored    number
	  newestMessageAt   number | null   (among the messages this run stored)
	  nextSyncAt        number | null
	  durationMs        number
	  counters          IngestResult plus undecrypted: events, messagesStored, historyStored, historySkipped, historyStopped,
	                    skipped, unmatchedUpdates, unknownChats, splitChats, splitContacts, failures, firstFailure,
	                    newestMessageAt, rowsWritten (every row the run wrote as `Sql` counts them, before its final
	                    `sync_state` write), undecrypted (messages that came as a CIPHERTEXT stub)

`failed`, `cancelled` and a budget `skipped` return a command failure after `sync_state` is written: `conflict`, `upstream`, `timeout` or `budget`. A refusal because the account is not paired is `conflict` and writes nothing. `GET /status` reports the stored `sync_state`, the budget and `databaseSize`, which replaces a separate health command.

The `sync` command's effect is `fetch`. Every run makes WhatsApp tell senders their messages were delivered to this device (see [Sending and the service mode](#sending-and-the-service-mode)), and read-only mode still syncs, because a read-only service that never syncs has nothing to read.

### Built in PR 7a

What `src/wa/sync*.ts`, `src/wa/intake.ts` and `src/wa/budget.ts` do, and where that differs from the proposals above.

**Every socket stores what it receives** (a change of scope, decided in this pull request). The page's "check connection" (`auth.status { connect: true }`) opens a 30-second connection that receives the queue, acknowledges it and, as built before, dropped it: the very loss this pull request exists to stop. So the `Connection` calls an `attach` hook for every socket it builds, before any other await, and `SyncRunner.attach` installs an `Intake` on it: `tapEmitted(sock.ev)` first, then an `ev.process` handler that runs `ingest` on each map, synchronously, with the tap's map as `options.emitted` and `history: { messages: 0, rows: 0 }` (history is off). The tap's map goes with the intake, and the handler stays until Baileys' `end()` destroys the buffer, which removes it. A sync run adopts the connection in flight (a status check's, say) and takes over its end, which removes that attempt's settle timer. A pairing or logout connection gets an intake too, and stores what it receives. PR 7c's "a connection never receives without storing" is therefore true from PR 7a for every connection the `Connection` class opens (the handshake probe builds its own socket and has no queue).

**Maps are ingested as they arrive, one transaction each.** The decision the plan left open. A cut loses nothing already stored, and a map is never held in memory across a deploy. **Measured** (2026-12-14, `test/sync-budget.test.ts`, Workers test pool, Baileys' own event buffer, counted rows as `Sql` charges them): an empty run costs 4 rows (the start and the end write of `sync_state`, and the alarm), 384 a day at 15 minutes; 100 queued messages in one map to 10 existing chats cost 620 (6.2 a message), and 30 live messages, one to a map, cost 240 (8 a message). The one-per-map figure is what grouping would save: up to 2 rows a message, 1.6 against 6.2 batched. For one personal account, at 8 rows a message the allowance of 70,000 holds about 8,700 live messages a day, and the Signal session row each decrypted message writes (inferred, 1 row) brings it to about 7,700; a busy personal account receives a few hundred to a couple of thousand. So no grouping window is built: it would have put a deploy-sized loss window in front of messages WhatsApp has already acknowledged, to save rows nobody is short of.

**The done rule as built** (`src/wa/sync-run.ts`, `judge`): the plan's rule, with these differences. (1) "Activity" is the latest of the flag, the last map and the last moment a poll saw Baileys buffering; the poll is every 250 ms in every phase once the socket is open. `isBuffering()` is not a signal that work is in flight: after a tick's flush (below), or Baileys' own 100 ms flush while a second buffered function runs, it reads false while that function still works. So after the flag the rule rests on the quiet time, and a buffered function that runs longer than 2 s (an app-state resync waiting on the network) can be cut: the run ends `drained` and what the function emits after the end is lost (`test/sync.test.ts`, "cuts a buffered function"). The pin Live check below would show it: a pin made during a run whose patch has not arrived when the run ends `drained`. (2) The deadline is 60 seconds from the start of the run and includes the connect, which has its own 20 seconds. (3) Quiet is 2 seconds. All three numbers are **guessed** and sit in `SYNC_TIMING`; PR 7a's live checks replace them. With them, four production runs after a 15-minute gap ended `drained` in 3.1 to 3.8 s (**measured**, 2026-12-14); the busy-gap check says whether 2 s cuts a longer queue. (5) **The flag is not required** (added after the first build's three production runs never saw it, 2026-12-14). The four runs since all got it, so this path has not run on production. Before the flag, a run ends `ended: "quiet"` once Baileys is not buffering and nothing (no map, no buffering, no open) has happened for `quietWithoutFlagMs`, 5 s. It is a success like `drained`: `run: "ok"`, `lastSuccessAt` moves, no warning. Why it is safe: every tick and the final flush write what Baileys holds, so nothing acknowledged is lost by ending early, and a stanza Baileys never acknowledged is redelivered on the next run (**inferred**). Why 5 s: the production traffic ended 1.6 s after the open, so 5 s is three times that and above the flag's 2 s, and a quiet-gap run then lasts about 8 s, inside the Perf mark of 10 s. Too short a value cuts a run while WhatsApp still has a batch on the way; what it had not sent waits 15 minutes for the next run (**inferred**), and a stanza being decrypted at the cut is the same risk the flag path carries. The phases keep their names: `draining` is a run the flag has not reached, `settling` one it has. (4) The budget ends a run too: after each map `BudgetMeter` charges the rows `Sql` counted, and at `ROWS_BUDGET` the run ends `budget` after the map that passed it is written whole (a map can overshoot by its own size). The run is one `stage` (`connecting`; `draining` or `settling`, each with its intake and its one timer; `done`), and `SyncRunner.#done` is its only exit: it ends the socket, records `sync_state` (or `failed`/`internal` when that write fails), writes the `sync` line, sets the alarm and answers every caller. A test counts timers after every outcome.

**Write what Baileys holds on every tick.** A paired socket buffers from the connect until the flag or 30 s, and Baileys sends each receipt before it emits the message, so the first build left acknowledged messages in memory for up to 30 s: a queued message was not in `messages` 20 s into a run. Each tick that finds Baileys buffering now calls `ev.flush()` (`Intake.writeHeld`), so what was received is written within about one poll. It never calls `ev.buffer()` again. The first build did, before the flag, counting on Baileys' flush at the flag to close it; with no flag that buffer read as Baileys' on every tick, so a run whose traffic was all queued could never be quiet (`test/sync.test.ts`, "a run the flag never reaches", fails with it put back). That `buffer()` is also the plainest difference between the code whose production runs never saw the flag and the code whose runs do, and a replay did not tie the two (Known limits). What it bought, grouping queued messages into fewer maps, costs at most the one-message-a-map figure the budget already uses. After the flag it never did either: a review found that a tick landing between one buffered function's end and Baileys' 100 ms check, with a second function started before that check, left Baileys' count at 1 with nothing to take it down, so `isBuffering()` stayed true, every run on a quiet account held the socket for the full 60 s and ended `deadline` and `partial`, and `lastSuccessAt` never moved (`test/sync.test.ts`, "a tick that lands between two buffered functions", fails with the `buffer()` put back). **Measured** (2026-12-14, `test/sync-budget.test.ts`): 100 queued messages to 10 chats cost 6.2 rows a message when they arrive within one tick and 8 when each tick writes ten of them as its own map, the one-message-a-map figure the budget already uses. What `flush()` leaves behind: conditional chat updates (mute, archive, pin, mark-read from the app-state sync, created only during an initial sync, `Utils/chat-utils.js` about 856-865) stay in the next buffer until their chat appears in a history set or an upsert, and `destroy()` drops them. A flush mid-run carries them over, so it loses nothing the run would have kept, and the final flush before `end()` does not cover them either: a conditional update whose chat never arrived in that connection is lost. That matters only once history is on (PR 7b).

**Flush, then end.** Ending a socket is `Connection.#finish`, which calls the intake's `beforeEnd` (an `ev.flush()`) before `endSocket`. The ingest handler is not removed there: Baileys' `end()` awaits the WebSocket close before it destroys the buffer, and a message whose handling was already in flight sends its receipt in that window and is buffered by `upsertMessage` after the final flush. So the intake wraps the socket's `ev.destroy` to flush once more before Baileys empties the buffer, and the handler stays until `destroy()` removes it. What Baileys emits after that is lost. The connection owns the intake: `openForRun` resolves it, and a run ends its socket with `concludeRun(intake)`, which ends that attempt as `cancelled`; only the `sync` line says why the run stopped. The handler is synchronous, so ingest has committed when `flush()` returns. A close from WhatsApp is announced through `connection.update` before Baileys destroys its buffer (`Socket/socket.js` about 472-507), so the same hook stores what the buffer held when WhatsApp closes first. What it cannot save is a message whose decryption was still running, which the buffering check is there to avoid, and a cut by a deploy.

**Other decisions.** `SYNC_INTERVAL_MINUTES` and `ROWS_BUDGET` are read by `syncInterval` and `rowsBudget` (the plan named only the first and put it in `sync-interval.ts`; the budget's reader lives in `budget.ts`), and a bad value falls back to its default and sets `intervalFallback` or `budgetFallback` on the `sync` line. The alarm calls the runner directly and not `Account.execute`, because `sync` is a `fetch` command that read-only mode allows, so the mode check would pass anyway; the run writes the `sync` line, with `lateMs` for an alarm, and a joined call writes none. `alarm` lines record only a failure to set or clear the alarm. An `interrupted` run is recorded in the constructor's `blockConcurrencyWhile`, at warning level, since every merge cuts a run. A run whose own code throws still ends: it records `failed`/`internal`, sets the next alarm and returns a failure. The runner keeps `sync_state` in memory and writes it through; memory moves first, so with every write failing (a full database) the alarm still backs off (**measured** in the Workers test pool with fake timers, not on the edge: 15, 30 and 60 minutes over three fires, with a status request before each, where the first build set it in the past each time). CIPHERTEXT stubs are counted from the maps (`countUndecrypted`) in `undecrypted`, in the result and on the line.

**Known limits.**

- A run can report `drained` and `ok` while Baileys' offline processor still holds nodes it has not handled, and so not acknowledged: the flag means the server finished sending, and processing stops when the socket closes. WhatsApp should redeliver them on the next connection (**inferred**), so `lastSuccessAt` can overstate a drain. The busy-gap and soak checks below settle it.
- Rows written by the status, logout and pairing sockets are charged to the day's budget in memory, and reach `sync_state` only with the next run's write. A deploy before that run loses them from the count (**inferred** from `BudgetMeter`). The budget check below compares the count with the dashboard.
- The first build's production runs (code of #23 and #24, three alarm runs on 2026-12-14, all `partial`) ended at the 60 s deadline because the flag never reached the run (`flagMs` null; the measured lines are in [When a sync is done](#when-a-sync-is-done)). The four runs of be78467 got it about 10 ms after the open. Why the first build missed it is **unexplained**. be78467 changed four things that could matter: the tick's `buffer()` after its flush before the flag, Baileys' logger from silent to `dependency` lines, a `CB:ib` listener on Baileys' `ws`, and a flush in `ev.destroy`. A replay of the old order on Baileys' real `makeEventBuffer` delivered the flag to the listener and to `ev.process` with the old tick and the new, and the source agrees (`AGENTS.md`, "The sync", which also names the one path that would hide it). The first build logged no `ib` stanzas, so whether WhatsApp sent it `offline` is not known. If a later run ends `quiet`, its line says which of these holds: the client never became active (a `dependency` line with code `logger` and "failed to send initial passive iq"); WhatsApp sent no `offline_preview` (`drain.ib` without it); it sent one and no `offline` came (`drain.ib.offline_preview` alone, its `attrs.count` the queue's size, and a batch of 100 may need another request); `offline` came after another child of its stanza, where Baileys' handler never looks (`drain.ib.offline.notFirst` above 0); or the stanzas were live, not queued (`drain.upserts` with `notify` and no `append`). One failure stays invisible: Baileys' `offline_preview` handler awaits its `offline_batch` send with no catch, so a failed send is an unhandled rejection that no logger sees.
- A run can end `quiet` while Baileys awaits a network answer with nothing buffering, for example a stanza it has received but not yet acknowledged. Such a stanza is redelivered on the next run (**inferred**). The busy-gap check below settles it.
- `ended: "quiet"` counts as a success even when the `offline_preview` count in `drain.ib` is larger than what arrived, and Baileys asks for one batch of 100. Decide once production shows `drain.ib`; if the count runs ahead of what is stored, make that run `partial`. On the three runs with lines the previews counted 1, 3 and 1 `message` stanzas and the runs stored 1, 2 and 1 messages (**measured**); whether the third stanza of the second was one ingest skips (a protocol message, say) was not read.
- The `ib` attributes kept in `drain.ib` are numbers (`numericAttrs` in `src/wa/intake.ts`), and `redact` reads only strings. A new attribute kept there must stay a count, never an id or a JID. Settled by review of any change to `numericAttrs`.
- `ROWS_BUDGET` is per account, and the Free plan's 100,000 rows a day are for all accounts together. That is safe with one account. A second account needs the budget split, decided when one is added.

**What the fake cannot show** (`test/fake-whatsapp.ts` says it too): the fake runs Baileys' own event buffer, so consolidated maps, `flush`, `isBuffering` and `end()` dropping the buffer are real, and `receive` records the receipt before the message is emitted. It does not model Baileys' decryption, the offline queue's size and its ten-at-a-time processing, whether the server sends more than the first batch of 100, a rejected phone number, an expired code, or any crypto. Those need the live checks.

### Commands that need WhatsApp

**Proposal** (PR 7c), for commands with effect `fetch`, `outbound` or `session` that ask for a connection:

- A command reuses the connection of a running sync.
- Without one, it connects, and that connection runs a sync with trigger `connect`: it writes what arrives and updates `sync_state`. A connection never receives without storing. (PR 7a declared `connect` without a use and removed it; PR 7c adds it back with its caller.)
- A connection shared by a sync and one or more commands needs a hold count, ended when the last holder lets go, not a second `managed` flag beside the one a sync sets.
- After the last such command the connection lingers until the done rule is met, and at least 2 s after a send, for retry receipts. Then it closes.
- `auth.status` loses `connect: true`. The page's "check connection" button calls `sync`.

### History on first pairing

Today the session sets `shouldSyncHistoryMessage` to return false, so a paired device processes no history and no initial LID mappings. PR 7b turns it on for `INITIAL_BOOTSTRAP`, `RECENT`, `PUSH_NAME`, `NON_BLOCKING_DATA` and `ON_DEMAND`, and leaves `FULL` and `INITIAL_STATUS_V3` off, with `syncFullHistory: false`.

History is asked for once. The settings (`requireFullSync`, `historySyncConfig`) sit in the registration node, which Baileys sends only while `creds.me` is unset, that is, at pairing (`Socket/socket.js` about 320, `Utils/validate-connection.js` about 77-100, **read from source**). `shouldSyncHistoryMessage` only decides whether Baileys processes what arrives. **Inferred:** a device paired before PR 7b has lost its initial history for good and must be paired again to get it. The node hard-codes `recentSyncDaysLimit: undefined`, so the service cannot ask for less.

**Proposal:** the cap is on writing. Each chunk's messages are written newest first until `HISTORY_MESSAGE_LIMIT` (default 2,500, **guessed**, about 17,500 budget rows); chats and contacts from every chunk are written. All history writes stop at half the day's budget, so the day's live messages keep the other half. Skipped messages come back only through on-demand backfill, `fetchMessageHistory`, which asks the phone (**inferred**: it must be online).

### Cost and offline limits

The one measured connection, a 30-second `auth.status` probe, cost about 3.8 GB-s: 365 GB-s a day at a 15-minute interval, against 120 GB-s for a 10-second sync. A pending timer keeps an object billed (**documented**), and Baileys' event buffer sets timers that `end()` clears only in part (`Utils/event-buffer.js` about 34-53 and 141-167). PR 7a measures both. **Measured with fake timers** (2026-12-14, `test/sync.test.ts`): after every ending of a run, `vi.getTimerCount()` is 0, Baileys' buffer timers included, because `end()` destroys the buffer; a run's own single timer is cleared where it ends. The billed duration needs the live check.

WhatsApp disconnects linked devices "after 30 days of inactivity" ([About linked devices](https://faq.whatsapp.com/378279804439436/?locale=en_US), fetched 2026-12-13), far beyond any interval. How long it keeps undelivered messages for an offline device is not documented; PR 7a measures it.

## REST API

PR 4 builds the routing layer. Later pull requests add routes.

### Rules

- **One route table**, `ROUTES` in `src/api/routes.ts`, a list of `route({ method, path, command, params })` rows: `params` names where each query or body parameter comes from. The path parameters are the path's own `:name` segments, derived by a type and never declared. The router builds the raw parameters and calls `Account.execute`, and the command's valibot schema validates them. A route adds no logic.
- **No JID, phone number or message text in a URL** (**proposal**, decision 13). Cloudflare's invocation log records each request's URL path (**documented**; **inferred** for the query string, so the design assumes it). Paths carry only the account name and opaque store ids (`chat_42`, `msg_mnetxydfjoz`). JIDs travel in bodies. Built: every name that may appear in a URL is in the closed `UrlName` (`'cursor' | 'limit' | 'kind' | 'force'` from `QUERY`, plus the path names `chat` and `message`). `route()` does not compile for a path or query name outside it, for a path segment the command has no parameter for, or for a body on a `GET` or `DELETE`, so adding a phone number to a URL means changing that type.
- **The router decodes query values.** Each `QUERY` entry has a decoder (`limit` digits to a number, `force` `'true' | 'false'` to a boolean), run before `execute`, and a value that does not decode is `params`. A query name or body key the route does not take is `params`, and the message names what the route takes, never what was sent (a body key can be a JID). Commands see the same types from the pages, from a query and from a body.
- **Bodies are bounded.** A route with no body parameters accepts an absent or empty body and refuses one with content after its first chunk. A route with one reads at most `MAX_BODY_BYTES`, 4 x 65,536 + 1,024 bytes (WhatsApp's text limit, about 65,000 characters per the owner and not checked, at up to 4 bytes each, plus the JSON), counted as the bytes arrive, and refuses more with `params`, as it does invalid UTF-8, a broken-off upload, and nesting deeper than 32 levels. The gateway Worker has 10 ms of CPU a request on the Free plan.
- **Response bodies.** A list returns `{ items, nextCursor, syncedAt }`, `limit` 20 by default for messages and search and 50 for chats and contacts, with the cursors from [Tables](#tables); a `limit` outside 1 to 200 is `params`, not clamped, so a caller that asked for 500 learns it. A single item returns `{ item, syncedAt }`. `syncedAt` is the last successful sync, so a caller can see how stale the data is. **Every time in every read response is an ISO 8601 string in UTC with milliseconds (`2026-12-14T09:30:00.000Z`)**; the store keeps milliseconds. The read commands' exact shapes are in [Read responses](#read-responses). Any other command returns its result object. `POST /pairing` returns `auth.start`'s result: `{ method: 'qr', qr }` (the QR text, which the client draws), `{ method: 'code', code }`, or `{ method, linking: true }` once the phone has accepted.
- **One error shape**: `{ "error": { "code": "<code>", "message": "<text>" } }`. The status comes from `HTTP_STATUS` in `src/http.ts`: `params` 400, `unauthorized` 401, `forbidden` 403, `not_found` 404, `conflict` 409, `budget` 429, `internal` 500, `upstream` 502, `timeout` 504. `unauthorized`, `budget` and both kinds of `not_found` (the router's, for an unknown route or account, and a command's) are built. PR 7a, whose `sync` is the first command that checks the write budget, adds `budget` in one change: the status entry, the `CommandFailure` variant `{ ok: false, code: 'budget', error, retryAfterSeconds }`, the router's `Retry-After` (seconds to the next 00:00 UTC, rounded up, never negative), the `LEVEL` entry, the page hint, and the tests. **Built in PR 8:** `not_found` is a command error code (status 404, a warning-level `command` line, a page hint) for an id or a cursor the service did not make for that call, whether unknown, malformed, deleted, or made for another list. Its message names what was not found (`there is no such chat`) and never quotes what the caller sent.
- **Bearer authentication** as today (`tokenMatches`). **Logs**: `Account.execute` writes the command line; the gateway adds none, because Cloudflare logs every invocation.

### Routes

All under `/v1/accounts/:account`, except the first two. Every row is a **proposal** (decision 1) unless built.

| Method | Path | Command | Effect | Parameters | PR | Why this shape |
|---|---|---|---|---|---|---|
| GET | `/v1/version` | none | | | built | |
| GET | `/internal/handshake` | none | | | built | |
| GET | `/status` | `auth.status` | session | none | 4 | Carries `sync_state` from PR 7a; no separate health route. |
| POST | `/pairing` | `auth.start` | session | body: `method`, `phone` | 4 | The phone number stays out of the URL. |
| DELETE | `/pairing` | `auth.cancel` (new) | session | none | 4 | `cancelPairing`'s rule moves into `Session`. |
| DELETE | `/session` | `auth.logout` | session | query: `force` | 4 | |
| POST | `/sync` | `sync` | fetch | none | built (7a) | |
| GET | `/chats` | `chats.list` | read | query: `kind`, `cursor`, `limit` | built (8) | Groups are chats (`?kind=group`): one id space. |
| POST | `/chats/lookup` | `chats.lookup` | read | body: `phone` | built (8) | Phone number to chat, JIDs and contact, from the store. |
| GET | `/chats/:chat` | `chats.get` | read | path: `chat` | built (8) | A group includes `group` (subject, description, participants). |
| GET | `/chats/:chat/messages` | `messages.list` | read | path: `chat`; query: `cursor`, `limit` | built (8) | |
| POST | `/messages/search` | `messages.search` | read | body: `query`, `chat`, `cursor`, `limit` | built (8) | Search words are message content and can be a phone number. |
| GET | `/messages/:message` | `messages.get` | read | path: `message` | built (8) | |
| GET | `/contacts` | `contacts.list` | read | query: `cursor`, `limit` | built (8) | |
| POST | `/messages` | `messages.send` | outbound | body: `chat` or `phone`, `text`, `replyTo` | 9 | A first message to a number has no chat id yet. |
| GET | `/messages/:message/media` | `media.get` | fetch | path: `message` | 10 | |

The RPC route `POST /v1/accounts/:account/commands/:name` is removed in PR 4, once the three auth commands have routes. The pairing page does not use it: it calls `Account.execute` directly.

**OpenAPI** (**proposal**): not built until a client needs it; the route table and valibot schemas can generate it in one small pull request.

### Read responses

Built in PR 8 and reshaped after two independent reviews (2026-12-14), because the main caller is a language model and PR 8b exposes these results as MCP tools, so a shape is hard to change once an agent depends on it. The types in `src/read/types.ts` are the contract: the tools return these objects as they are. Every result carries `syncedAt`, the time of the last successful sync or null before the first, added once by `defineRead` (`src/commands/read.ts`).

- **Times** are ISO 8601 strings in UTC with milliseconds (`2026-12-14T09:30:00.000Z`): a model reads them without arithmetic, and a client parses them in one call. The store keeps milliseconds; the views convert (`src/read/time.ts`). A reaction's time comes from the sender, so a value no date can hold is left out rather than failing the page.
- **Ids** are opaque. A chat is `chat_<n>`. A message is `msg_` and its stored integer in base 26 over the letters a to z (`msg_mnfiyimawlk`: 11 letters for any message since 2009, 12 at most), so a message id holds no digit and no logged path a run of 7 digits; `test/store/ids.test.ts` checks 100,000 ids over the range a stored message can have. Every other spelling is `not_found`. Cursors are opaque base64url.
- **In a message view, absent means none.** A message leaves out `text`, `isExcerpt`, `editedAt`, `revokedAt`, `media`, `quoted`, `reactions` and `chatName` when it has none, and a `Person` leaves out `jid` and `name`: the owner is `{ "me": true }`. The one null kept is `quoted.id`, which says the quoted message is not stored. Chat and contact views keep their fields, with null for an unknown name or time.
- **`ChatView`** (`chats.list` and `chats.lookup` items, `messages.list`'s `chat`): `id`, `jid` (the form first seen), `kind` (`dm`, `group`, `newsletter`, `broadcast`), `name`, `lastMessageAt`, `unreadCount` (**approximate**: counted from the messages stored here), `archived`, `pinned`. `chats.get` adds `altJid` and `group`: `{ description, ownerJid, participants: [{ jid, altJid, name, admin }] }`, or null for a group the service stored no details for.
- **`MessageView`** (`messages.list` items): `id`, `chat`, `time`, `from`, `kind`, `text` (a media message's caption), `isExcerpt`, `editedAt`, `revokedAt` (the text is then gone), `media` (`{ mime, name }`, never bytes), `quoted` (`{ id, text, isExcerpt, from }`, text cut to 300 characters with an ellipsis and then `isExcerpt: true`, so a caller knows to fetch it with `messages.get`), `reactions` (`ReactionCount`: `[{ emoji, count, byMe }]`, one entry per emoji, most first, `byMe: true` when the owner is among them; a removal is not counted; no reactor is named, so a list looks none up). A search hit adds `chatName`. `messages.get` adds `chatName`, gives the whole text, adds `media.size`, and gives `reactions` as `ReactionView`: `[{ emoji, by, time }]`, one per reactor, named. `messages.list` returns `{ chat, items, nextCursor, syncedAt }`.
- **One text rule for every list** (`cutText`, `src/read/messages.ts`): a text of up to 2,000 characters is whole; a longer one is cut to 2,000, from its start in `messages.list` and centred on the first word found in `messages.search`, with an ellipsis at each cut end and `isExcerpt: true`. 2,000 characters is about 300 to 350 words, several phone screens, so an ordinary long message is whole and only a pasted article or essay is cut (a judgment, not measured on the owner's messages). `messages.get` returns the whole text. The cut is made in the view because the contentless FTS5 table keeps no text for `snippet()`.
- **Page sizes**: `messages.list` and `messages.search` 20 by default, `chats.list` and `contacts.list` 50; at most 200; a `limit` outside 1 to 200 is `params`.
- **Names**: a person is named by the name the owner saved on any of the contact rows for any of the person's JIDs, else a verified business name, else the name the person gave WhatsApp (`namesOf`, `src/read/names.ts`). One person can be two contact rows, which the store never merges. A group is named by its subject. **`ContactView`**: `{ pn, lid, name }`, one name.
- **`chats.lookup`** takes `{ phone }` in the body (separators and a leading plus stripped, then 7 to 15 digits, the rule `auth.start` applies) and returns `{ items, contact, syncedAt }`: the one-to-one chats held under the number's JID or its LID, newest activity first (a split leaves two), and the contact or null. The LID comes from the mapping Baileys keeps in the key store (`storedOtherForm`, one row read) or from the contact. A number nothing holds is 200 with an empty list.
- **`messages.search`** takes `{ query, chat?, cursor?, limit? }` in the body: `query` 1 to 1,000 characters; an unknown or malformed `chat` is `not_found`.
- **Descriptions**: every read command has a `description` (`defineRead` requires one), which PR 8b uses as the tool's description: what it returns, what its ids are for, how fresh the data is (`syncedAt`, and `POST /sync`), and that ids are reused (below).

Examples (made-up data). A chat in `chats.list`:

	{ "id": "chat_12", "jid": "24680135792468@lid", "kind": "dm", "name": "Ann Example", "lastMessageAt": "2025-12-14T09:31:02.000Z",
	  "unreadCount": 2, "archived": false, "pinned": true }

A message in `messages.list`:

	{ "id": "msg_mnfiynrskku", "chat": "chat_12", "time": "2025-12-14T09:31:02.000Z",
	  "from": { "jid": "24680135792468@lid", "name": "Ann Example", "me": false }, "kind": "text", "text": "the park gate at noon",
	  "quoted": { "id": "msg_mnfiyimawlk", "text": "where do we meet?", "from": { "me": true } },
	  "reactions": [{ "emoji": "👍", "count": 3, "byMe": true }, { "emoji": "❤️", "count": 1 }] }

The same message's reactions in `messages.get`:

	"reactions": [{ "emoji": "👍", "by": { "me": true }, "time": "2025-12-14T09:32:00.000Z" },
	  { "emoji": "👍", "by": { "jid": "15550002222@s.whatsapp.net", "name": "Bob P", "me": false }, "time": "2025-12-14T09:33:10.000Z" }, ...]

A hit in `messages.search` for `needle`, in a long message:

	{ "id": "msg_mnexnecflwt", "chat": "chat_7", "time": "2025-12-13T08:00:00.000Z",
	  "from": { "jid": "15550002222@s.whatsapp.net", "name": "Bob P", "me": false }, "kind": "text",
	  "text": "…before anyone books. Whoever finds the needle first wins. Then we all…", "isExcerpt": true, "chatName": "Trip planning" }

**Rows read** on the 100,000-message fixture of `test/read/budget.test.ts` (**measured**, 2026-12-14, local workerd, through each command's `execute`; each mark is the figure, so a change that reads more fails): 50 chats 199; the 3 groups among 1,002 chats with `kind=group` 1,002 (the index is `(last_message_at, id)`, so the kind is checked row by row and a rare kind reads every chat); one chat 5; a group of 256 members 770; a group of 1,024 members with both forms 5,097 (about 5 a member); a phone number 13; 50 messages of a one-to-one chat 56, of a group with 30 senders, quotes and reactions 95; 200 messages each quoting another and carrying 50 reactions in 5 emojis from people spread over all 1,000 contacts, 893 rows and 95,303 bytes of response, and the default 20 of them 173 rows and 9,743 bytes (with every reactor named, as before the counts, 3,803 rows and 1,296,203 bytes, and 3,023 rows and 129,833 bytes: about 3 rows a name, and the names were almost all of the body; the earlier fixture hid it because its reactors were the same 50 people); 50 search hits across 50 chats 387, in the group 148, 20 hits in a chat 48; one message 8; 50 contacts 51. A name costs about 3 rows (the `json_each` row, the index entry, the contact row). Storing names on the chat row would cut the reads and cost a write whenever a name changes, and writes are the binding limit, so it was not done. A read writes 0 rows, through `Account.execute`, on an unpaired and on a paired account (`test/read/writes.test.ts`).

**Known limits**, each with where it is settled:

- **Ids are reused.** A message id is freed when the newest message of its second is deleted, and a chat id when the newest chat is deleted (`chats.id` has no `AUTOINCREMENT`), so an id an agent kept can later name another message or chat; a reviewer showed `GET /messages/<old id>` returning another chat's message. Production holds rows, so the tables are not changed in PR 8. The descriptions say it. **A blocker for [PR 9](#pr-9-send-text).**
- **Reads have no daily bound.** See decision 19; to decide before the MCP endpoint goes live.
- **`chats.list` orders by last activity**, so a chat that gets a message between two pages can be skipped (it moves to the first page). Its description says so. Message and search cursors are by id and stable.
- **`chats.lookup` does not know the extra-digit forms** of Mexican (`52 1 ...`) and Brazilian (the ninth digit) numbers: a number typed in the other form finds nothing. Settled when someone needs it; WhatsApp's `onWhatsApp` resolves it, but that needs a connection and is not a read.
- **The search excerpt can miss the match** when the index matched without diacritics (`cafe` finds `café`): the cut then starts at the beginning of the text. `isExcerpt` is still set, and `messages.get` has the whole text.

### Search

**Built in PR 5, and different from the first proposal.** A query is split into words on whitespace, and each word is quoted as an FTS5 phrase with its quotes doubled, inside a `text : (...)` column scope, so user input cannot form FTS5 syntax or raise a syntax error: `OR`, `NEAR(`, `*`, `-`, `^`, `text:x` and an unbalanced quote are all words. A NUL counts as a space (FTS5 reads a bound string to its first NUL, and `"apple` plus a NUL was a syntax error). A word with no letter or digit is dropped, and a query with none searches nothing. At most 32 words are read. Results come newest message first, because message ids are time-ordered:

	SELECT m.* FROM messages_fts f JOIN messages m ON m.id = f.rowid
	WHERE messages_fts MATCH ?1 AND f.rowid < ?2          -- ?2: the cursor, or the largest id
	ORDER BY f.rowid DESC LIMIT ?3                         -- limit + 1, to know whether a next page exists

`?1` is `text : ("w1" "w2")`, and with a chat filter `text : ("w1" "w2") AND chat_id : "42"`. `messages_fts` has a second column, `chat_id`, which holds the chat's id as a word, so a search in one chat reads only that chat's matches, and the `text` scope stops a search for "42" matching by chat. FTS5 walks its index in rowid order and stops at the limit, so a page reads about `limit` + 1 matches and their message rows whatever the word's frequency. **Why not the first proposal:** it read the newest 1,000 matches and joined them to `messages` to filter by chat, with a 2,100-row budget. Measured on 100,000 messages (2026-12-14) the best variant read 1,607 rows for a chat with 2,000 matches and 2,001 for one with 18, and a straightforward one 2,607 and 3,001; and a filtered window can hold fewer than `limit` hits, so the page had to say where the window stopped, which no single statement could return without reading the window twice (4,000 rows). With the chat in the index a page reads 101 rows (50 hits), or 36 for 18 hits, the cursor is the last hit, there are no short pages, and `SEARCH_WINDOW` is gone. **The table is contentless** (`content=''`, `contentless_delete=1`; **measured**, 2026-12-14, local workerd, against the external-content table it replaced, `content='messages'`). Every PR 5 mark was the same on both: rows written per case, 1.15 shadow rows per entry, rows read for every page and search, and 295 and 688 bytes a message. The 100,000-message fixture was 18,071,552 bytes against 17,887,232 (1% more); after 50 edits and 50 deletes of 100 messages the contentless table had 10 segment rows and the database shrank from 94,208 to 81,920 bytes, where the external-content table grew to 15 rows and kept 94,208. It is simpler: an entry is deleted by rowid, so no step has to read the old text before the row changes, and FTS5's own `integrity-check` passes (on the external-content table it reported corruption, because rows with no text have no entry). The chat is still bound as text (`String(chatId)`): a number binds as a real, which FTS5 indexes as the words `1` and `0`, and 10 tests failed when that was broken on purpose. **How FTS5 reads count** (**measured**): a `MATCH` counts one row read for each match it delivers, and nothing for the index pages it walked; an `IN` list through `json_each` read 153 rows for 51 ids, so each id counts about three rows with its lookup. **Inferred:** ordering by relevance (`bm25`) scores every match before a limit applies, so a common word would read every matching row against the 5 million a day. These read figures are a lower bound: FTS5 reads its own index through statements no cursor counts (**inferred**). Every list's `limit` passes through `pageSize` (`src/store/ids.ts`): a whole number from 1 to `MAX_PAGE_SIZE` (200), because SQLite reads every row for a negative `LIMIT` and refuses `2.5` with `SQLITE_MISMATCH`.

## Sending and the service mode

**Two layers.** Built: `defineCommand` refuses an `outbound` command in read-only mode before it parses parameters (PR 2c). PR 9 adds the second, so a misclassified command still cannot send: `Session` gives any command that needs WhatsApp a narrow `Fetcher` (history and media re-upload requests, `onWhatsApp`), and a `Sender` (`sendMessage`) only to `outbound` commands in `read-send` mode; otherwise it throws `forbidden`. A lint rule allows a value import of `makeWASocket` only under `src/wa/`, so nothing else can build a socket. Baileys' pure helpers (`jidDecode` in `src/ui/views.ts`) stay importable anywhere, as "Baileys first" in `AGENTS.md` asks.

**The first outbound command**, `messages.send`, text only (**proposal**):

- Baileys' `sock.sendMessage(jid, content, options)` sends; the service builds no protobufs. The target is `chat` (a store id) or `phone`; a phone with no stored chat is resolved with Baileys' `onWhatsApp`, and the chat row is created from the answer.
- No outbox table. Baileys emits the sent message as `messages.upsert` of type `append` with status PENDING (`emitOwnEvents` defaults to true, `Defaults/index.js` about 55; **read from source**), so ingest, which accepts `append`, stores it with `from_me` set. It is emitted on `process.nextTick` after `relayMessage` wrote the frames, before any server ack, through a buffered function that flushes about 100 ms later (`Socket/messages-send.js` about 1135, `Utils/event-buffer.js` about 141-167). An `end()` before that flush leaves WhatsApp with the message and the store without it; the linger and the flush before `end()` close that window, an eviction or a deploy does not. A failure before transmission is retried once. A failure after transmission may have started returns `upstream` saying delivery is unknown, and is never resent.
- Baileys answers a recipient's retry request through the socket's `getMessage` (`Socket/messages-recv.js` about 1061), which reads `raw` from the store.

**What Baileys sends without any command** (**read from source**; `AGENTS.md` "What Baileys sends on its own" has the lines): presence `unavailable` on every open, an `inactive` receipt for every incoming message, acknowledgements and retry requests, and with PR 7b protocol messages to the owner's own devices. Withholding the receipts in read-only mode is **unverified**, and **inferred** to break delivery, because WhatsApp redelivers a message with no receipt.

## Media on demand

**Proposal.** No R2. `GET /messages/:message/media` runs `media.get` (effect `fetch`, no WhatsApp socket) in the `Account`:

1. Decode the message from `raw` and pass it to Baileys' `downloadMediaMessage` (or its media part to `downloadContentFromMessage`), which fetches the file from WhatsApp's CDN (one subrequest) and decrypts it as it streams (**measured** in the Workers test pool, 100 KB).
2. Stream the decrypted bytes to the client with `Content-Type` and `Content-Length`.
3. Check the HMAC as the bytes pass, with the MAC key from Baileys' `getMediaKeys`. This is the one custom piece: Baileys' download path does not check it (`createHmac` appears only in the upload path of `Utils/messages-media.js`, about 324). On a bad MAC the stream is aborted and the log line says `media_mac`. A file of 1 MiB or less (**guessed**) is buffered and checked first, so it fails cleanly with 502.

There is no archive. Once WhatsApp's CDN has dropped a file, the endpoint returns `not_found`; getting it back needs the socket method `updateMediaMessage` through the phone (later, if asked). How long the CDN keeps media is **unverified**. `MEDIA_MAX_BYTES` caps downloads, set from PR 10's CPU measured on the edge: 100 MiB took 85 ms locally, and local CPU understated the edge 6 to 9 times for PBKDF2.

## Logging

Built in PR 2d (owner decision 2) and documented in `AGENTS.md` ("Logging"): one structured JSON line per command, connection attempt and pairing, written only by `log` in `src/log.ts`, with nothing that identifies a person. PR 7a added the kinds `sync` and `alarm` and the connection endings `drained`, `deadline` and `budget` (`AGENTS.md`, "Logging", has the fields); PR 10 adds `media`.

## Build and deploy

- Baileys is pinned to an exact version; a bump reruns the `ws` and PBKDF2 shims and `scripts/extract-wasm.mjs`, and `npm run test:canary` catches a broken patch. No newer Baileys 7 release than rc14 is available through the npm proxy (checked 2026-12-13).
- Workers Builds deploys `main` and builds a Preview per branch with its own Durable Object namespace. Previews do not inherit production secrets or top-level `vars`: `wrangler.jsonc` repeats them under `previews`. A Durable Object migration cannot be rolled back with `wrangler rollback`.
- No pull request may add a product, binding or setting that needs a paid plan or a payment method. One that adds a product cites its free allowance from Cloudflare's current documentation and adds a row to [Free tier budget](#free-tier-budget). One that writes rows states its rows per message and checks them against the budget.

## Pull requests in landing order

	built:  PR 1 ─> PR 2 ─> PR 2b ─> PR 2c ─> PR 2d ─> PR 3 ─> PR 3b ─> PR 4 REST ─> PR 5 store ─> PR 6 ingest ─> PR 7a sync ─> PR 8 read (built, not deployed)
	next:   PR 7a live checks ─┬─> PR 7b history
	                    └─> PR 7c connections ─┬─> PR 9 send (blocked on reused ids, see PR 9)
	        PR 8 live and perf checks ───────────┤
	        PR 8 ─> PR 8a find by name, inbox ─> PR 8c OAuth ─> PR 8b MCP endpoint live (decisions 17 and 19 first)
	        PR 10 media after PR 8. The live checks of PRs 8 and 10 wait for PR 7a.

- Baileys before custom code (owner decision 7): check `node_modules/baileys/lib/index.d.ts` before writing a helper, keep custom code only where Baileys has nothing equivalent or it cannot run on `workerd`, and write the reason next to it. A reviewer sends back a helper that duplicates a Baileys export.
- PR 8's code can be built beside PRs 6 and 7 on fixture rows. Its live check, and PR 10's, need a synced account with stored `raw`.
- Review-gated before merge: PR 7a (it consumes WhatsApp's queue), PR 7b, and PR 9 (anything that sends).
- Every live check runs on a deployed Worker on the Free plan. Every perf check records its baseline first.
- A live check that pairs or sends uses a secondary number, with the owner.

### PR 1: scaffold and handshake canary

- [x] Change: a Worker and an `Account` Durable Object; `GET /internal/handshake` opens a Baileys socket and returns whether WhatsApp issued a pairing ref. Every route requires a bearer token.
- [x] Live: 10 of 10 production calls passed over 61 minutes (366 to 856 ms), and 2 of 2 on a Preview.
- [x] Perf: 36 ms startup, 6.2 MiB bundle (pass marks 400 ms and 10 MiB).

### PR 2: session and pairing

- [x] Change: Baileys auth state on Durable Object SQLite, QR and phone-code pairing, `auth.status`, `auth.logout`, and a revoked-session marker, tested against a fake socket.
- [x] Result: you pair a phone and `auth status` reports paired. **Measured on production, 2026-12-14:** the owner paired their phone through `/ui` at 07:48 UTC, and `GET /v1/accounts/default/status` reports `paired`. The method was QR code (owner decision 12). The pairing went through the page, not a direct API call.
- [x] Live: redeploy. Pass: `auth status` still reports paired and the socket reconnects without a new QR. **Measured on production, 2026-12-14:** a deploy followed at 07:56 UTC and the account stayed paired. "Check connection" on the account page then answered "WhatsApp accepted the stored session.", with a `connect` log line `openedBy: 'status'`, `openMs` 1,511, `ending: 'cancelled'`, `outcome: 'ok'`, no error-level line, and 199 ms of CPU in the `Account` object. The line asked for a secondary number; whether the phone was one is not recorded.
- [ ] Live: run `auth.logout`. Pass: the phone's linked-devices list no longer shows the device. Record what WhatsApp sends back to the `remove-companion-device` request, so a later change can wait for that answer and report `unlink: 'confirmed'` instead of `'requested'`.
- [ ] Perf: none. Record `skip: no hot path`.

### PR 2b: pairing UI

- [x] Depends on: PR 2.
- [x] Change: a server-rendered page at `/ui` with no client JavaScript: sign in with the API token, pair by QR or code, cancel a pairing the phone has not accepted, check the connection, log out. `auth.status` reports a pairing in progress as a tagged union; `auth.start` normalises `phone` to 7 to 15 digits. `AGENTS.md` ("The pairing pages") has the rules.
- [x] Unit: sign-in and cookies, the CSRF matrix with the headers browsers send, every page state, cancel before and after acceptance, QR decoded back from the SVG, the code flow, escaping, security headers.
- [ ] Live: deploy, open `/ui`, sign in, pair a secondary number by QR and again by code. Pass: the page reaches "Paired" with no manual reload, and "log out this device" removes it from the phone's linked-devices list. **Partly proven on 2026-12-14:** one pairing with a real phone through `/ui`, by QR code. Open: pairing by code, whether the page reached "Paired" with no reload, and the logout check, which has not been run.
- [x] Fix: the code flow failed on production with `Pbkdf2 failed: iteration counts above 100000 are not supported (requested 131072).` `src/wa/pbkdf2-shim.ts` fixes it (#12; "Baileys on workerd" in `AGENTS.md`), and its self-test passed 3 of 3 on production. One real pairing has run (see PR 2), by QR code, so pairing by code with a real phone stays unproven until one runs.

### PR 2c: service mode

- [x] Depends on: PR 2b.
- [x] Change: `SERVICE_MODE` as a deploy variable, every command's `effect`, and the read-only check inside `execute` (`AGENTS.md`, "Service mode"). "A command without an effect does not compile" is enforced by types only; at run time such a command is refused in read-only mode.
- [x] Unit: the reader for every value shape, the check in both modes before parameter parsing, the registry's effect table, inherited names refused. Four parts were broken on purpose, and tests failed for each.
- [ ] Live: switch `SERVICE_MODE` to `read-send` in `wrangler.jsonc` on a deployment and deploy. Pass: `GET /v1/version` and the account page change to read and send. Switch it back. Pass: both read only again. Also set the variable in the dashboard, then deploy. Pass: the deploy replaces the dashboard value (expected from Wrangler 4.168's config schema, **unverified**).
- Carried to PR 9: the second layer, so that in read-only mode a command is never handed a socket that can send. Carried to PR 7a: what Baileys sends without a command.

### PR 2d: structured logs

- [x] Depends on: PR 2c.
- [x] Change: the shared log helper from [Logging](#logging); only `src/log.ts` writes to the console.
- [x] Unit: the fields and level of every kind and ending, the redaction table, and planted secrets kept out of every line. Three leaks were planted one at a time, and tests failed for each.
- [x] Live: on production on 2026-12-13, `command`, `connect` and `pairing` lines appeared in `wrangler tail`, successes at log level and the code-pairing failure at error level.
- [x] Perf: `redact` reads at most 1,000 characters: 100,000 characters took about 0.02 ms in Node 22.

### PR 3: remove the wacli port

- [x] Depends on: #12, merged.
- [x] Files: delete `src/store/`, `test/store/`, `test/fixtures/store/`, `tools/` (the Go oracle and its tests). Edit `package.json` (drop the `fixtures` script), `.github/workflows/ci.yml` (drop `tools/fixtures/*.test.mjs`), `vitest.config.ts` (drop the `unit-store` project and its exclude), `.oxlintrc.json` (drop the `*.generated.ts` and `test/fixtures/**` ignores), `AGENTS.md`, `spikes/free-tier/`. Add `src/db/sql.ts` and `test/sql.test.ts`.
- [x] Change: `inList` moves to `src/db/sql.ts` with its 5,000-value test, and the guard against hand-built `?` lists, `test/inlist-guard.test.ts`, scans all of `src/`. `AGENTS.md` loses "The store port" and the store rows of "Layout", and keeps the SQLite limits with the new path and the lessons in [Lessons carried from the port](#lessons-carried-from-the-port). The gate loses the Go requirement. `spikes/free-tier/rows-written.test.ts` is reduced to the lean measurements, since it imported `src/store/`. The wacli figures it measured, and the commit to rerun them from, moved into `spikes/free-tier/README.md`.
- [x] Result: no Go, no generated schema, no store. `grep -rn "src/store\|tools/fixtures\|fixturegen" src test scripts .github package.json vitest.config.ts AGENTS.md` prints nothing.
- [x] Unit: the gate passes with coverage at 100%. The `inList` test passes from its new path.
- [x] Perf: none. Record `skip: no runtime change`.

### PR 3b: Baileys replacements and what stays custom

- [x] Depends on: none in the end. It touches no file that PR 3 removes.
- [x] Change, from the audit (each candidate run on `workerd` in the Workers test pool):
	- `linkedNumber` in `src/ui/views.ts` uses `jidDecode(jid)?.user`, falling back to the raw string because `jidDecode('nonsense')` is `undefined`. The gateway already loads Baileys through `./account`, and `wrangler deploy --dry-run` measured the bundle at 6404.49 KiB before and 6404.33 KiB after (**measured**).
	- `deferred()` in `src/wa/connection.ts` is gone. `Promise.withResolvers` runs in the Workers test pool and `compatibility_date` is 2026-11-01; `tsconfig.json` adds `ES2024.Promise` to `lib`.
	- Not adopted: `useMultiFileAuthState` for the handshake's key store, because its module-level `fileLocks` map grows with every call.
- [x] Kept, with the reason: the table is now in `AGENTS.md`, "Baileys first".
- [x] Unit: the existing tests pass unchanged. New tests render the page for a device JID, an agent JID (`user_agent:device`), a LID and a string that is not a JID. Only the agent form differs from the old split, so that case is the one that guards the change. Coverage is 100%.
- [x] Live: on the pull request's Preview (Free plan, 2026-12-13), `auth.start` with `method: 'qr'` returned a QR through the changed `Connection`, `auth.logout` cancelled it (`unlink: 'not_linked'`), and `GET /internal/handshake` passed with `pairingKey.ok: true`. No phone scanned the code.
- [x] Perf: none. Record `skip: same calls, same paths`.

### PR 4: REST routes, auth commands moved

- [x] Depends on: PR 3b.
- [x] Files: `src/api/routes.ts`, `src/api/router.ts`, `src/gateway.ts`, `src/http.ts`, `src/log.ts`, `src/commands/define.ts`, `src/commands/auth.ts`, `src/commands/registry.ts`, `src/wa/session.ts`, `src/ui/handler.ts`, `test/api*.test.ts`, `test/gateway.test.ts`, `test/service-mode.test.ts`, `AGENTS.md`.
- [x] Change: the route table and router from [REST API](#rest-api), with the four auth routes. `auth.cancel` is added, and the page's cancel calls it. The error body becomes `{ error: { code, message } }` on every API response, 401 and 404 included. `COMMAND_ROUTE` and its handler are deleted, and `AGENTS.md` "Layout" names the REST routes.
- [x] Built differently: `not_found` is the router's answer only, so it is not in `LEVEL`, and neither is `unauthorized`: neither has a log line. `budget` and a command-level `not_found` came with PR 7a and PR 8 (see [REST API](#rest-api)). A wrong method on a known path is 404, not 405. The router decodes query values, the URL names are closed in the types, and a body is bounded. `GET /status` takes no `connect`, so a connection check is not reachable over REST yet. `auth.cancel` returns `{ cancelled: false, state }` when nothing is pairing and `conflict` once the phone accepted. A router refusal of a stray query or body key is `params`. A call into the account that throws is a 500 in the one shape, caught once in the gateway for every path but `/ui`, with an `unexpected` log line (`surface: 'api'`, as `handleUi` writes `'page'`).
- [x] Result: `curl -X POST .../v1/accounts/default/pairing -d '{"method":"qr"}'` returns a QR. The old RPC route returns 404.
- [x] Unit: the compiler refuses a wrong row (one `@ts-expect-error` per rule) and a row made without `route()`, and a test refuses a repeated path parameter and two rows of one method that can match one path; a parameter from the wrong source gets `params`; query values decode and a bad one gets `params`; an empty body on a route that takes none passes in every shape a client sends it (through the Worker's loopback) and a body with content is refused, and a body over the bound is refused, with or without a true Content-Length; each error code gives its status and the one shape; a malformed store id gives 404 (**not built**: no route has a store id yet, so PR 8 adds it); `auth.cancel` at each waiting stage and after acceptance; 401 without the token; the page still pairs and cancels.
- [x] Live: on a Preview, run `GET /status`, `POST /pairing` with QR, `DELETE /pairing`. Pass: 200, 200, 200, and no invocation log for the Worker shows a path or query with a run of 7 or more digits. Run on production on 2026-12-14: 200, 200 with a QR, 200, and no logged URL had a run of 7 or more digits across 59 invocations.
- [x] Perf: `$workers.cpuTimeMs` in Workers Logs. Pass: p99 under 5 ms on API requests, and p99 under 8 ms on `/ui` pages that draw a QR, over at least 20 cold and warm page loads. Above 8 ms, the `Account` renders the SVG once per QR text and stores it, in this pull request. Measured on production on 2026-12-14 with `cpuTime` from `wrangler tail`: API requests took at most 2 ms (pass). The QR page took 5 to 40 ms over 20 loads, median 19 ms (fail). The remedy is a follow-up pull request: the `Account` draws each QR once and keeps the drawing in memory with the offer (`perf-qr-in-account`). There the page takes 0.032 to 0.038 ms warm in local workerd, against 1.30 to 1.35 ms before (`spikes/free-tier/gateway-cpu.test.ts`). After its deploy, on production the same day: the QR page took 0 to 5 ms over 20 loads, median 1 ms (pass), and API requests at most 2 ms.

### PR 5: the lean store

- [x] Depends on: PR 3.
- [x] Files: `src/db/sql.ts` (the counting `Sql` wrapper), `src/store/schema.ts`, `src/store/types.ts`, `src/store/ids.ts`, `src/store/chats.ts`, `src/store/messages.ts`, `src/store/contacts.ts`, `src/store/search.ts`, `src/store/rows.ts`, `src/wa/auth-store.ts`, `src/wa/buffer-shim.ts`, `src/wa/protobuf-check.ts`, `src/account.ts`, `src/log.ts`, `test/store/*.test.ts`, `test/buffer-shim.test.ts`, `test/protobuf-check.test.ts`, `test/sql-guard.test.ts`, `spikes/free-tier/store-budget.test.ts`.
- [x] Change: the tables in [The store](#the-store), created in one idempotent schema step beside the auth tables (the `Account` constructor runs it); typed functions to upsert and read each table, resolve a chat or contact by either JID form, and search; time-ordered message ids, opaque ids and cursors; `AuthStore` moved onto `Sql`, so its rows count toward the budget. Nothing calls the store from a command yet. Built differently: `messages_fts` has a `chat_id` column and search has no window (see [Search](#search)); the id's `n` is the number after the highest in the second; `src/wa/buffer-shim.ts` makes protobuf encoding work for long strings in local workerd, and is not installed until the edge's answer to `protobufLongString` says where it goes (see [Tables](#tables)). After two independent reviews (2026-12-14): the FTS5 table is contentless (see [Search](#search)); an edit no longer revives a revoked message or overwrites a newer edit; times are `EpochMs`, converted from Baileys' seconds by `waTimestampMs`; every page size is bounded; the writes ingest needs were added (`deleteChat`, `fillChatJids`, `fillContactJids`, `addUnread`), with `reactions` as `proto.IReaction[]` and `status` as `proto.WebMessageInfo.Status`; a group never takes an alt JID; chats and contacts share one identity rule (see [Identity](#identity-phone-numbers-and-lids)); `AuthStore` takes only `Sql`.
- [x] Result: the store answers every query the read endpoints need, on fixture rows: chat list with a kind filter and cursor, a chat's messages, a message by id or by key, search with and without a chat, chat lookup by either JID form, contacts list, and a chat's name from its contact.
- [x] Unit: idempotent upserts, and no FTS5 row for a repeated message; a chat found by `jid`, `alt_jid` and a mapping; a mapping joining two rows fills neither and is counted (`split` on the result; `splitChats` is ingest's sum); edits, revokes and both deletes keep the FTS index equal to `text` (a checker built on `fts5vocab` that is itself tested to fail); integer ids in time order, for two messages in one second and for history written newest first; search input `"`, `*`, `NEAR(` and `-` neither fails nor changes the query; every row once across pages, with more rows than the default limit. Each area was broken on purpose and a test failed (list in the pull request).
- [x] Budget: rows written, counted by `Sql` without the allowance (**measured**, 2026-12-14). Pass: a new text message with an existing chat at most 4 (**4**); 100 text messages in one transaction with one chat update at most 405 (**402**; the chat update that moves `chats_recent` costs **2**); a media message without caption at most 3 (**3**); an unchanged contact or chat upsert 0 (**0**); a new contact at most 3 (**3**). The shadow rows of one FTS5 insert: **1.15** (one `docsize` row and 0.15 of a segment row), for 100 events one at a time and for 100 in a transaction, the same for the contentless table as for the external-content one. Not marked, recorded for ingest: a delete of one message 2, `deleteChat` of 10 text messages 21, an unread delta 1, a mapping fill 2 per row and 0 again.
- [x] Budget: rows read on a 100,000-message fixture of 1,000 chats, one holding 10,000 (**measured**, 2026-12-14, a test: `test/store/reads.test.ts`). Pass: a page of 50 messages in one chat at most 60 (**51**, for a chat of 10,000 and one of 90); a page of 50 chats at most 60 (**51**); a search for a word in 20,000 messages with `limit` 50 at most 2,100, with and without a chat filter (**101** with no filter, **101** in the chat of 10,000, **36** for 18 matches in a chat of 90; the window the plan assumed read 2,607 and 3,001, see [Search](#search)). How FTS5 reads count is in [Search](#search).
- [x] Perf: search with a chat filter on 100,000 messages in the test pool, under 100 ms (**measured**: 0.1 to 0.3 ms a call, ten calls timed together, since the clock ticks in whole milliseconds; asserted under 100 ms in `test/store/reads.test.ts`). Baseline: 2 to 8 ms in the spike.
- [x] Perf: storage (**measured**, 2026-12-14, `test/store/storage.test.ts`): 295 bytes a message without `raw`, 688 with it (the payload is 358), for 1,000 messages built with Baileys `proto`. Superseded in PR 6, which measures through ingest and asserts the figures (287 and 683, [Tables](#tables)).
- [x] Perf: bundle (**measured**, 2026-12-14, `wrangler deploy --dry-run`): 6410.86 KiB on `main` (9d1918e) and 6414.86 KiB with the store, 4.0 KiB more (gzip 1062.29 to 1063.93 KiB). After the review's changes, 6415.01 KiB (gzip 1063.88 KiB).
- Measured by `spikes/free-tier/store-budget.test.ts` (README has the command): the rows written per case, the shadow rows, the rows read and the time, and the storage. Real tests hold the pass marks: `test/store/budget.test.ts`, `test/store/reads.test.ts`, `test/store/storage.test.ts`.
- [x] Live: on this pull request's Preview on 2026-12-14, a fresh account answered `GET /status` with 200, so the schema step ran on the edge: FTS5 with `contentless_delete=1` and `remove_diacritics 2` is supported there. The four routes, the refusals and the pairing page behaved as before.

### PR 6: ingest

- [x] Depends on: PR 5.
- [x] Files: `src/ingest/*.ts`, `test/ingest/*.test.ts`, `test/fixtures/events/index.ts`, and the changes below to `src/store/`, `src/account.ts` and the tests that pinned the buffer shim. The real ingest function replaces the preview of this mapping in `test/store/baileys-messages.ts` (`KIND_OF` and the text extraction), and the storage fixture builds its rows through ingest.
- [x] First: read `protobufLongString` from `GET /internal/handshake` on a deployed Preview. Read on PR 5's Preview on 2026-12-14: `ok: false`, `out of range`, 3 of 3, so the edge has the bug and `Account` installs the shim in this pull request (done: the constructor installs it first; the probe reads `ok: true` in the test pool; the edge itself is **inferred**, to be read on this pull request's Preview).
- [x] Carried from PR 5's second review (2026-12-14), each settled with tests:
  - An edit or a revoke that arrives before its message: in one map the message is written first; across maps ingest counts it in `unmatchedUpdates` and records nothing (see [Ingest](#ingest) for why, and the limit).
  - `waTimestampMs` cuts a time to the receive time plus one hour and reads a plain `{ low, high }` through Baileys' `toNumber`.
  - `findContact` matches every LID and every phone-number JID it is given, as `findChat` does; a new row still takes the first of each form.
- [x] Budget, restated after review (**measured**, 2026-12-14, Workers test pool, `test/ingest/budget.test.ts`): 4 counted rows per text message plus 2 per chat touched per map, so a per-message mark depends on how many messages share a map, which ingest does not choose. Counted: 402 rows for 100 messages to 1 existing chat, 406 to 3, 410 to 5, 420 to 10; 470 with 5 new chats and 10 new contacts among 10 chats. Budget rows (counted plus the FTS5 allowance): 800 for 100 one-message maps to 30 existing chats, 8 a message, the shape of live traffic; 705 for one map of 100 messages to 30 chats with 5 new chats, 5 new contacts and 10 changed push names. Nothing is written per message beyond the row and its FTS5 entry: a chat update is one per chat per map (unread folded into it), a contact write happens only when a name changes, and a new chat costs its 4 rows once.
- [x] Change: the mapping in [Ingest](#ingest), as `ingest(sql, events, options)`. Nothing connects. It calls the store's functions and encodes `raw` with `proto.WebMessageInfo.encode` after taking the thumbnails off, which works because `Account` installs the buffer shim. `addUnread` is gone: ingest folds unread into the chat's one `updateChat`, as a number computed from the row it read. After two reviews that ran it against Baileys' real buffer (2026-12-14): message times come from `tapEmitted` (`src/wa/emitted.ts`); a failed item's counters and chat changes are dropped with its savepoint; a live message inside a history set is stored as live; PLAYED counts as read; LID mappings are read from `signal_keys` inside the transaction (`storedOtherForm`), which removed `resolveLids` and `options.pnOfLid`; `options.raw` is gone ([decision 6](#decisions-for-you)).
- [x] Result: every event type the service stores has a tested mapping, before any sync takes WhatsApp's queue. The mapping table's rows are each covered in `test/ingest/`: messages of every stored kind, edits, revokes, reactions, receipts and statuses, chats and contacts upserts and updates, deletes, LID mappings, groups, history sets under the cap and the budget, and the kinds the plan skips.
- [x] Unit: 128 tests in `test/ingest/`. The ones that depend on what the buffer does emit into Baileys' own `makeEventBuffer` and ingest the map it flushes (`test/ingest/buffer.test.ts`): upsert then receipt, then read, then edit, in one flush and across two; an edit then a receipt of a stored message, and a later edit after them; READ then DELIVERY_ACK for a stored, a pending and a history message, and the ordinary order; a live message moved into a history set under a spent cap; a merged revoke; a voice note played. The rest are constructed events of the exact Baileys 7 types (built with `proto`), with: a DM first seen by phone then by LID; an edit, revoke and reaction naming the target by the other JID form, and one that misses and is counted; `remoteJidAlt` ignored on a sent and a broadcast message; own-message status in a DM and through group receipts; a READ from another device lowering `unread_count` once; the unread rules of `chats.update`; a sent message's upsert of type `append`; a history chunk over the cap and over the budget; `status@broadcast` skipped; a map with a broken event in the middle; and the same map written twice writing 0 rows the second time. Each area was mutated once and a test failed (`AGENTS.md`, "Testing lessons"). PR 7a adds a recorded self-sent stanza to `test/fixtures/events/`, which settles what WhatsApp sends in `remoteJidAlt` there.
- [x] Budget: 4 counted rows per text message plus 2 per chat touched per map (**measured**, above). Pass: nothing more per message, which `test/ingest/budget.test.ts` pins for 1, 3, 5, 10 and 30 chats.
- [x] Perf: 100 live messages in one map took 4 to 5 ms and 2,500 history messages 129 to 141 ms in local workerd (**measured**, 2026-12-14, three runs), so about 1 s on the edge (**inferred**, 6 to 9 times). Storage through ingest (**measured**, 2026-12-14, asserted in `test/store/storage.test.ts`, 900 messages after a base of 100, bytes and `raw` over the same 900): 287 bytes a message without `raw`, 683 with it (payload 360), 569 with `raw` for media, polls and our own messages only (payload 254). Bundle (**measured**, 2026-12-14, `wrangler deploy --dry-run`): 6415.63 KiB, gzip 1064.06 KiB with the shim installed (PR 5: 6415.01 KiB); ingest is not imported yet, so it is not in that figure, and with it imported temporarily the bundle was 6452.73 KiB, gzip 1073.75 KiB (+37.1 KiB, +9.7 KiB gzip).
- [x] Live: none. `skip: nothing connects`. PR 7a proves it against WhatsApp.

### PR 7a: scheduled and on-demand sync

Built on branch `feat-sync`, merged as #23 and deployed on 2026-12-14. [Built in PR 7a](#built-in-pr-7a) says what was built and what differs from the proposals. Tick a Live box only after running it as written, with `BASE` the deployed Worker's URL and `API_TOKEN` read from `.prod.vars` (never printed).

- [x] Depends on: PRs 4 and 6. Review-gated: two independent reviews ran on the first build; their findings (messages held for up to 30 s after their receipts, an alarm loop on a full database, a lost alarm, a lost running record, rows spent on refusals, and the structure above) are fixed on this branch.
- [x] Files (as built): `src/wa/sync.ts`, `sync-state.ts`, `sync-run.ts`, `sync-interval.ts`, `budget.ts`, `intake.ts`, `connection.ts`, `session.ts`, `socket-options.ts`, `src/commands/sync.ts`, `registry.ts`, `auth.ts`, `define.ts`, `src/api/routes.ts`, `router.ts`, `src/http.ts`, `src/db/sql.ts`, `src/account.ts`, `src/log.ts`, `src/ui/views.ts`, `wrangler.jsonc`, `vitest.config.ts`, `test/fake-whatsapp.ts`, `test/sync*.test.ts`.
- [x] Change: `sync_state`, the `sync` command and `POST /sync`, the alarm handler, `ensureScheduled()`, the done rule for later syncs, the flush before `end()`, the join, the backoff, the budget stop. History stays off. `GET /status` reports `sync_state`. The fake hands Baileys' own `makeEventBuffer` to the session, so the maps the sync tests see are consolidated as on a real socket.
- [x] Install the tap, exactly so: `Intake` calls `tapEmitted(socket.ev)` first thing in its constructor, which the `Connection` runs right after the socket is built and before its next await; the same map is `options.emitted` for every `ingest` call of that socket and goes with the intake. `test/sync.test.ts` ("is the message's own, not its receipt's, because the sync installs the tap") fails with the tap left out (deliberate break, 2026-12-14).
- [x] Count `CIPHERTEXT` stubs on the `sync` line and in the result as `undecrypted`.
- [x] Log `failures` and `firstFailure` on the `sync` line, at error level when `failures` is above 0.
- [x] Decide how maps are grouped before ingest: each map as it arrives, in its own transaction. **Measured** (2026-12-14, `test/sync-budget.test.ts`): 6.2 rows a message when a gap's queue arrives in one map, 8 when messages arrive one to a map, plus 4 rows a run (384 a day), before the Signal session row; see [Built in PR 7a](#built-in-pr-7a) for why that is enough for one personal account.
- [ ] Live: pin a chat on the phone during a sync and record the unit of the `pinned` that app state delivers; PR 7b compares it with history's. (`pinned` is stored as it arrives; run `POST /sync`, pin a chat on the phone within the 2 to 60 seconds the connection is open, and read the value from the database once PR 8 can: until then there is no endpoint that shows `pinned_at`.)
- [x] Unit (1,082 tests in the gate, 100% coverage): the interval and budget parsers; every outcome row of the state table and its alarm time, never at or before now; the done rule (2 s of quiet after the flag and 5 s without it, ending `quiet` as a success, quiet extended by activity, no end while a poll sees buffering, the deadline, the budget); a message acknowledged while the queue drains stored by the next tick; a buffered function after the flag stored when it emits within the quiet time, and cut when it does not; a tick between two buffered functions not leaving Baileys buffering; what Baileys emits while `end()` awaits the close stored; a request between the due time and the alarm writing nothing and leaving the alarm; `lateMs` of an alarm that wakes a fresh object, also when the constructor moved the due time; the flush reaching ingest before `end()` on every ending; one socket for concurrent `sync` calls and alarms, and a joiner getting a failure; refusals writing no rows, and a repeated budget skip writing none; `ended: 'budget'` mid-run with the whole map written; `interrupted` from a stale running record; `ensureScheduled()` idempotent (0 rows on a repeat), one call at a time, keeping the record of a run that starts during it, and following pairing, logout and revoke; the alarm backing off when the state can never be written, and throwing only when the next alarm cannot be set; a failed schedule repaired by the next request; no timer left after any outcome, a failed tick included; a revoke and a logout during a run; the HTTP route, `Retry-After`, and the status.
- [ ] Result: with no client attached, a paired account syncs on schedule and stores what arrives. `POST /sync` returns fresh state. **Proven against the fake only** (including through HTTP); the Live boxes prove it against WhatsApp.
- [x] Live, first, the part that ran (**measured** on production, Free plan, 2026-12-14, two alarm runs 15 minutes apart, `wrangler tail`): alarms fire on the Free plan (`lateMs` 344 and 416), so no Cron Trigger is needed. They stored 112 and 19 messages with `failures` 0 and wrote 1,328 and 277 rows; the first run, about 3 hours of backlog, wrote about 12 rows a message counting the Signal library's own writes, against the 8 the budget uses. The `Account` object used 3,181 ms and 1,428 ms of CPU. Connect `openMs` was 1,152 and 1,484. Counters: `events` 460 and 150, `skipped` 42 and 19, `unmatchedUpdates` 54 and 42, `unknownChats` 0 and 2, `undecrypted` 1 and 0.
- [x] Live, first, the pass mark. The first build failed it: both runs above ended `ended: "deadline"`, `run: "partial"`, `durationMs` 60,000, a warning line, so `lastSuccessAt` never moved, and a third alarm run with the `drain` report ended the same way with `flagMs` null: the flag never reached the run; 7 maps, the last 58,400 ms before the stop (`openMs` 1,231, object CPU 366 ms, 3 messages stored, `failures` 0, 53 rows). be78467 (#25) passed it (**measured**, production, 2026-12-14): four scheduled runs in a row ended `ended: "drained"`, `run: "ok"`, in 3.1 to 3.8 s. The first is known only from `GET /status` (`lastOutcome: "ok"`). The three with lines: `lateMs` 32, 348 and 34; `flagMs` 10, 0 and 11; `messagesStored` 1, 2 and 1 with `failures` 0; rows written 13, 40 and 20; object CPU 360, 478 and 152 ms; `drain.ib`, `drain.upserts` and `drain.logger` as in [When a sync is done](#when-a-sync-is-done), one `dependency` line per socket from Baileys' logger (the history warning), and no raw line. No `alarm` line was written: the tail of the three runs held only `sync`, `connect`, `command` and `dependency` lines (**measured**), and `GET /status` after the first of them showed `nextSyncAt` 753 s ahead. The no-flag rule (`ended: "quiet"`) has not run on production.
- [x] Live, first: deploy and let one alarm fire (passed by the be78467 runs above). After the first request to the deployed Worker the object schedules itself 15 minutes ahead. Run `curl -s -H "Authorization: Bearer $API_TOKEN" $BASE/v1/accounts/default/status | jq '.sync | {nextSyncAt, lastOutcome}'`, and read the time with `date -r $(( $(curl -s -H "Authorization: Bearer $API_TOKEN" $BASE/v1/accounts/default/status | jq '.sync.nextSyncAt') / 1000 ))` (macOS; on Linux `date -d @<seconds>`). Then run `npx wrangler tail wacli-claudeflare --format json` until it passes (the shape of a tail line was not checked here; match on the objects with `"kind":"sync"` and `"connect"` inside `logs[].message`). Pass: a `sync` line with `trigger: "alarm"`, `lateMs` under 60,000, `run: "ok"`, `ended: "drained"` or `"quiet"`, no `alarm` line, and `status` showing `lastOutcome: "ok"` and a later `nextSyncAt`. If no alarm fires within 5 minutes of `nextSyncAt` on the Free plan, switch to one Cron Trigger (`"triggers": { "crons": ["*/15 * * * *"] }` and a `scheduled` handler that calls `runCommand(env, "default", "sync", {})`; Free allows 5 triggers and 10 ms of CPU a run) and record it here.
- [ ] Live: busy gap. With the paired account idle, wait for an alarm's `sync` line, read `.sync.nextSyncAt` from `/status`, and send about 150 messages to it from another WhatsApp account within the next 10 minutes (a group of a second phone works), so the next alarm has not taken them. Before `nextSyncAt`, run `curl -s -X POST -H "Authorization: Bearer $API_TOKEN" $BASE/v1/accounts/default/sync | jq '{outcome, ended, messagesStored, durationMs, events: .counters.events, undecrypted: .counters.undecrypted, failures: .counters.failures, rowsWritten: .counters.rowsWritten}'`. Pass: `messagesStored` of the runs after the gap adds up to 150 (a second `POST /sync` for the rest is a finding, not a failure: record whether it brings the remaining ones, which also tests the first known limit above), `failures` 0, `undecrypted` at most a few, `ended: "drained"`. Read `cpuTime` of that `Account` event in `wrangler tail` for the CPU figure below.
- [ ] Live: 24-hour soak at the default interval, with one deploy in the middle and a message sent during the deploy. Start `npx wrangler tail wacli-claudeflare --format json > soak.log` (or read Workers Logs) and send one message from another account while `npx wrangler deploy` (or a merge) runs. After 24 hours: `sync` lines count about 96 plus the manual ones. Every line is `run: "ok"`, except at most one `run: "interrupted"`: the line the first start after the deploy writes for a run the deploy cut. There is none when the deploy landed between runs. The message is stored by the first run after the deploy (`counters.messagesStored` of its line). `counters.splitChats` and `counters.unmatchedUpdates` are near 0. `/status` shows `interruptedRuns` equal to the number of `interrupted` lines. **If WhatsApp does not deliver everything it queued, stop.**
- [ ] Live: leave the account unsynced for about 23 hours with messages sent. The interval is capped at 1,440 minutes, so the alarm itself would store the messages at 24 hours: the check runs `POST /sync` before it. Set `SYNC_INTERVAL_MINUTES` to `"1440"` in `wrangler.jsonc` (`vars`) and deploy. The alarm set before the deploy still fires within 15 minutes: wait for its `sync` line, note its time, and check that `/status` shows `nextSyncAt` about 24 hours ahead. Then send messages over the next 22 hours, with no `POST /sync` and no "Check connection" on the page, since either connects and stores (`GET /status` does not connect). At about 23 hours after the alarm's run, check that `nextSyncAt` is still ahead and that no `sync` line has been written since, then run `POST /sync`. Pass: `messagesStored` is the number sent since the alarm's run, and `ended: "drained"`. Set it back to `"15"` after.
- [ ] Perf: duration of one sync from the logs after a quiet gap and after the busy gap, and billed GB-s per day from the dashboard. Pass: a quiet-gap sync under 10 s, and so under 120 GB-s a day at 15 minutes. With the guessed rule a quiet sync lasts at least the 2 s of quiet, or the 5 s without a flag. Correct [Cost and offline limits](#cost-and-offline-limits) with the numbers.
- [ ] Perf: `cpuTimeMs` of the `Account` per sync, after a quiet gap and after the busy gap, from `$workers.cpuTimeMs`. Reference (**measured** 2026-12-14): a 30-second connection used about 3 s of CPU with a queue waiting and 199 ms without ([Free tier budget](#free-tier-budget)). Record the busy-gap figure against the 30 s per-event limit. Ingest of 100 messages took 4 to 5 ms locally (PR 6).
- [ ] Perf: no timer outlives `end()`: billed duration over idle intervals minus logged sync durations × 0.125 GB is about 0. Proven with fake timers only (`vi.getTimerCount()` is 0 after every outcome); the billed duration needs the dashboard.
- [ ] Budget: dashboard rows written against the day's logged `rowsWritten` (the `budgetRows` field of the last `sync` line of the day). Above a ratio of 1.5, raise the FTS allowance in `Sql`. Measured locally: 4 rows a run, 6.2 or 8 a message.
- [x] Perf: bundle (**measured**, 2026-12-14, `wrangler deploy --dry-run`): 6490.56 KiB, gzip 1083.74 KiB, against 6415.63 KiB and 1064.06 KiB on `main` before it (ingest, 37.1 KiB and 9.7 KiB gzip of the difference, was not imported until the sync). Of the 64 MiB the plan allows.

### PR 7b: history and the first sync

- [ ] Depends on: PR 7a. Review-gated.
- [ ] Files: `src/wa/socket-options.ts`, `src/wa/session.ts`, `src/wa/connection.ts`, `src/wa/sync.ts`, `src/ui/`, `test/sync*.test.ts`.
- [ ] Change: [History on first pairing](#history-on-first-pairing) and the first-sync done rule. The pairing connection becomes the first sync. `SETTLE_MS` is deleted. `pinned` stored in one unit: compare history's with the app-state unit PR 7a recorded, and convert one side ([What ingest does not settle](#what-ingest-does-not-settle)).
- [ ] Know first: with history sync off, every socket writes Baileys' warning that disabling all sync keeps it from the initial LID mappings and leads to instability and session errors (`Socket/socket.js` line 36; seen on a real local socket on 2026-12-14). It writes about 96 `warn` lines a day until this pull request, and is a reason to land it sooner ([Decisions for you](#decisions-for-you), 18).
- [ ] Know first: PR 7a writes what Baileys holds four times a second (`Intake.writeHeld`, [Built in PR 7a](#built-in-pr-7a)), which changes three things for history. (1) During the initial sync Baileys buffers so that live traffic reaches the handler together with or after the history set; the ticks release live messages before the history set, so ingest must accept history for a chat after newer live messages of it. (2) The ticks split one `messaging-history.set` into partial maps, each carrying the `progress` of its last chunk and `isLatest` if any chunk in it had it; Baileys' history cache survives a flush until it passes 10,000 entries, so a message is not handed over twice below that (**read from source**, `Utils/event-buffer.js` about 27-78 and 217-286), but the done rule must not read one map's `progress` or `isLatest` as the end of history. (3) `Intake` creates the history cap per map today (`history: { messages: 0, rows: 0 }` in its handler); with history on, the cap must be held per connection, or each partial map gets the whole cap.
- [ ] Know first: the flag. On production it arrives about 10 ms after the open (**measured**, four runs of be78467, [When a sync is done](#when-a-sync-is-done)), so the transition history waits for, `Connecting` to `AwaitingInitialSync` (`Socket/chats.js` about 1067-1076), happens on a normal connection. The first build's runs never got it, for a cause not found ([Built in PR 7a](#built-in-pr-7a), "Known limits"), so a first sync without it can happen: Baileys stays `Connecting`, so a history chunk moves it neither to `Syncing` nor to `Online`, no app-state sync runs on that path, and no `accountSyncCounter` update comes (**read from source**, `Socket/chats.js` about 975-1004). The first-sync rule then runs to its 5-minute deadline. Read `drain.flagMs` on the pairing connection's line, and do not make history depend on the service calling `ev.buffer()`, the change the measurements explain least (`AGENTS.md`, "The sync").
- [ ] Unit: the first sync does not end on `INITIAL_BOOTSTRAP` complete; it ends after RECENT `complete` or `paused` and the `accountSyncCounter` update, or at its deadline; the history cap and half-budget stop; a completed pairing closes with no 30-second settle.
- [ ] Live: pair a secondary number. Pass: the first sync stores history up to the cap, `rowsWritten` matches the budget columns, and a second sync adds nothing old.
- [ ] Perf: peak memory and `cpuTimeMs` of the `Account` during the pairing (812 pre-keys) and the first history sync. If an event fails on CPU, record it and stop for the owner.

### PR 7c: connections for commands

- [ ] Depends on: PR 7a.
- [ ] Files: `src/wa/session.ts`, `src/wa/sync.ts`, `src/commands/auth.ts`, `src/ui/`, `test/sync*.test.ts`, `test/ui*.test.ts`.
- [ ] Change: [Commands that need WhatsApp](#commands-that-need-whatsapp). `auth.status` loses `connect: true`, and the page's check calls `sync`.
- [ ] Unit: socket reuse during a sync; a `connect` sync for a command alone; the linger after the last command and after a send.
- [ ] Live: on a Preview with a paired account, press the page's check. Pass: one `sync` line with trigger `command`.

### PR 8: read endpoints

- [x] Depends on: PRs 4 and 5 for the code; PR 7a for the live check.
- [x] Files: `src/read/` (the shapes in `types.ts`, `time.ts`, names, chats, messages, contacts), `src/commands/{chats,messages,contacts,params,read}.ts`, `src/commands/define.ts` (`description`), `src/commands/registry.ts`, `src/api/routes.ts`, `src/store/` (`findChats`, `getChats`, `findContacts`, `getMessagesByWaIds`, the message key in `ids.ts`), `test/read/*.test.ts`, `test/store/ids.test.ts`, `test/service-mode.test.ts`.
- [x] Change: `chats.list`, `chats.get`, `chats.lookup`, `messages.list`, `messages.search`, `messages.get`, `contacts.list`, each with effect `read`, a description, and a route, with the response bodies in [Read responses](#read-responses). Departures from the first proposal: times are ISO 8601 strings; a message id is written in letters; a message view leaves out what it does not have; one text rule cuts every list at 2,000 characters; message lists default to 20; `messages.list` also returns `chat`; a search hit carries `chatName`; `limit` outside 1 to 200 is `params`; a cursor made for another list is `not_found`; `CommandContext` carries `sql`, and `defineCommand`'s `run` may return its result without a promise.
- [x] Result: a client lists chats, pages through a chat, searches, and finds a chat by phone number, all with JIDs only in bodies.
- [x] Unit: each route on fixture rows written through the store; `not_found` for an unknown or malformed id and for a cursor of another list, never quoting the input; every non-canonical message key refused, and no digit in 100,000 keys over the range a message can have; `chats.lookup` with typed separators, a number stored as `alt_jid`, a LID the contact holds, a LID only Baileys' mapping knows, and a split; a person named across two contact rows; group details; cursors stable while new rows arrive (a chat, a message and a match, each between two pages); the text rule and the default page sizes; no `raw` in any response; no log line with a JID, a run of 7 digits, a name, a text, or one of `log`'s masks; 0 rows written by every read through `Account.execute`; read-only mode allows every command; rows read at the measured mark for each command (`test/read/budget.test.ts`).
- [ ] Live: on the deployed service with a synced account. `BASE` is the Worker's URL; read the token from `.prod.vars` and never print it. In a second terminal, `npx wrangler tail wacli-claudeflare --format json > /tmp/tail.json`. Then:

		A=<the account name>; T=$(grep '^API_TOKEN=' .prod.vars | cut -d= -f2-)
		h() { curl -sS -o /tmp/r.json -w '%{http_code}\n' -H "Authorization: Bearer $T" "$@"; }
		h "$BASE/v1/accounts/$A/chats?limit=5"; jq '.syncedAt, (.items | length)' /tmp/r.json
		C=$(jq -r '.items[0].id' /tmp/r.json); h "$BASE/v1/accounts/$A/chats/$C"
		h "$BASE/v1/accounts/$A/chats/$C/messages?limit=5"; M=$(jq -r '.items[0].id' /tmp/r.json); echo "$M"; h "$BASE/v1/accounts/$A/messages/$M"
		h -X POST "$BASE/v1/accounts/$A/messages/search" -d '{"query":"<a word you know is in a message>"}'
		h -X POST "$BASE/v1/accounts/$A/chats/lookup" -d '{"phone":"<a number you chat with>"}'
		h "$BASE/v1/accounts/$A/contacts?limit=5"
		h "$BASE/v1/accounts/$A/chats/chat_999999"

	Pass: every call but the last returns 200 and the last 404; `syncedAt` is an ISO time within the last interval; `$M` is `msg_` and letters only; `grep -c '"raw"' /tmp/r.json` is 0 after each call; and `jq -r '.event.request.url' /tmp/tail.json | grep -E '[0-9]{7,}'` prints nothing. Read the names and senders of a few messages against the phone.
- [ ] Perf: p50 of `messages.list` under 50 ms at 100,000 messages, from `$workers.wallTimeMs`. Run `for i in $(seq 20); do h "$BASE/v1/accounts/$A/chats/$C/messages?limit=50"; done` for the busiest chat `C`, read `$workers.wallTimeMs` of those 20 invocations in Workers Logs, and take the median. Pass: under 50. The account holds far fewer than 100,000 messages today, so record its message count beside the figure. The unit suite only guards against a pathological slowdown (under 500 ms a page of 50 on 100,000 messages, `test/read/budget.test.ts`), because a tighter timing mark flakes under parallel load; this check holds the 50 ms mark.

### PR 8a: reads an agent needs first

- [ ] Depends on: PR 8. Lands before PR 8b, because these are the first two questions an agent asks and neither has a single call today.
- [ ] Change: (1) finding a person by name: a name in the body (`chats.lookup` with `{ name }` beside `{ phone }`, or a `contacts.find`, whichever the review prefers), matched against saved, verified and push names across both contact rows of a person, returning contact views that carry the id of the person's one-to-one chat; (2) an inbox read: messages across all chats since a time (`since`, an ISO time), read from the time-ordered primary key (a message id is its second times 1,000,000, so `id >= messageIdBase(since)` needs no index), with the same message view and text rule; and `unread` on `chats.list` (chats with `unreadCount` above 0).
- [ ] Acceptance: "what did Ann say" is one call to find her chat id and one to list it; "what came in since this morning" is one call; no name or time in a URL beyond an ISO time (whose digit runs are at most 4); rows read measured on the 100,000-message fixture and held as marks, a page of the inbox near `limit` + 1 plus its names; a name search that matches no contact is 200 with an empty list.
- [ ] Unit: a name found on either contact row of a split person; a name in a group only (no contact) is not found and says so; the inbox across three chats in time order with a stable cursor while new messages arrive; `unread` with none, some and all chats unread.

### PR 8c: OAuth

- [ ] Owner decisions 13 ("I want to add oauth but let's do it in it's own PR") and 14 ("Every caller"): OAuth protects the REST routes and the MCP endpoint alike. It replaces the token split of decision 16 as the way the agent's access is separated from the owner's.
- [ ] Order: after PR 8, and before the MCP endpoint (PR 8b) goes live. Until it lands, the read routes ship behind the existing bearer token.
- [ ] **Open, not yet asked:** who the identity provider is; what becomes of the bearer token (kept for the pairing pages and scripts, or retired) and of the pairing pages' own sign-in (a cookie signed with the token today); and whether it fits the Free plan with no new paid product (Cloudflare Access is excluded, because it asks for payment details; whatever stores clients and tokens must be a Free plan binding, and the gateway's 10 ms of CPU a request must hold for token checks). Settle these with the owner before the pull request.
- [ ] Unit: every REST route and every MCP tool refuses a request without a valid token; a token's scope limits what it reaches (an agent's token cannot reach pairing, logout or cancel); no token or code appears in a log line or a URL.

### PR 8b: MCP endpoint

- [ ] Depends on: PR 8 (the read commands), and PR 7a for anything live. Owner decision 11 ("add MCP endpoint"); the use is decision 10 (an AI agent reading the owner's personal WhatsApp).
- [ ] Change: a remote MCP server on the same Worker, over the same commands the REST routes run (status, `sync`, list chats, read messages, search; send only once PR 9 lands and only in `read-send` mode), behind bearer authentication, with no new Cloudflare product. It calls `Account.execute` like the REST router, so validation, the service-mode check and the log line apply unchanged, and a tool is a command with a name and a description, not new logic.
- [ ] **Open, to settle by a spike before the pull request:** whether to speak the protocol by hand or through an SDK. The spike checks the Free plan (the Worker's 10 ms of CPU a request, 50 subrequests) and the bundle size against the 6.25 MiB the Worker is at today, and runs a real MCP client against `wrangler dev`. **Open:** the transport (streamable HTTP, or the older HTTP with server-sent events). Neither is decided here.
- [ ] Before this endpoint goes live: [PR 8c](#pr-8c-oauth) (OAuth for every caller, owner decisions 13 and 14), decision 17 (lists of chats the agent may send to and may not read) and decision 19 (a daily bound on rows read). Every incoming message is untrusted text that the agent will read.
- [ ] Tools: a tool's description is its command's `description` (every read command has one). Its input schema comes from the command's valibot schema: every read schema converts to JSON Schema (objects, strings, picklists, bounded integers with defaults) except `phone` in `chats.lookup`, whose transform strips separators before its pattern applies; that tool declares `{ phone: string }` and states the rule in words (separators and a leading plus are stripped, then 7 to 15 digits with the country code). Converting adds a dependency or a small hand-written mapper; decide which in the pull request.
- [ ] Unit: each tool returns what its command returns, a tool call in read-only mode that would send is refused, and a call without a valid OAuth token is refused (PR 8c).
- [ ] Live: connect an MCP client to a Preview, list chats, search, run `sync`. Pass: each answers, and the logs show one `command` line per call.

### PR 9: send text

- [ ] Depends on: PRs 7c and 8. Review-gated.
- [ ] **Blocker: ids are reused** ([Read responses](#read-responses), "Known limits"). A send must not act on a chat id alone: require the chat's JID echoed with the id and refuse a mismatch, or first migrate the tables so no id is ever reused (`chats.id` with `AUTOINCREMENT`, a message counter that never steps back), which is a migration of production rows.
- [ ] Files: `src/wa/session.ts`, `src/wa/sender.ts`, `src/commands/define.ts`, `src/commands/send.ts`, `src/api/routes.ts`, `.oxlintrc.json`, `test/send*.test.ts`, `test/service-mode.test.ts`.
- [ ] Change: [Sending and the service mode](#sending-and-the-service-mode) (Baileys encodes a long text with the same protobufjs, so whether the edge needs the buffer shim matters here too; PR 6 settles it): `Fetcher` and `Sender`, the lint rule on `baileys` imports, `getMessage` from the store, `messages.send` and `POST /messages`, text only.
- [ ] Result: in `read-send`, a text sent through the API arrives once and is in the store.
- [ ] Unit: 403 in read-only mode over HTTP; a `fetch` command reaching for a `Sender` gets `forbidden`; one retry before transmission; unknown delivery after dispatch, never resent; `onWhatsApp` once for a new phone; `budget` without sending.
- [ ] Budget: rows written per send, counted by `Sql`, to a one-to-one chat and to a group of 10. Record both in [The daily write budget](#the-daily-write-budget). Pass: a one-to-one send at most 15 (**guessed**; Signal sessions are written per recipient device).
- [ ] Live: in `read-send` on a Preview, send to a second phone you own, once with no sync running and once during a sync. Pass: each arrives once. Switch back to `read-only`. Pass: the same call gets 403.

### PR 10: media download on demand

- [ ] Depends on: PR 8 for the code; PR 7a for the live check.
- [ ] Files: `src/media/*.ts`, `src/commands/media.ts`, `src/api/routes.ts`, `src/log.ts`, `test/media*.test.ts`.
- [ ] Change: [Media on demand](#media-on-demand).
- [ ] Result: `GET /messages/:message/media` returns the bytes the phone shows.
- [ ] Unit: Baileys' download decrypts a recorded encrypted blob in the Workers test pool; the decrypted bytes match `fileSha256`; a bad MAC aborts the stream and logs `media_mac`; a small file with a bad MAC gets 502 before any byte; a message with no media gets `not_found`; a CDN 404 or 410 gives `not_found`.
- [ ] Live: download a 10 MB video and a photo. Pass: the SHA-256 matches `fileSha256`.
- [ ] Perf: peak memory and `cpuTimeMs` of the `Account` during the 10 MB download. Pass: memory under 64 MB. Set `MEDIA_MAX_BYTES` from the CPU figure.

## Later, if asked

- **Media sending**: its own pull request after PR 9, with a live check, and it may not fit the Free plan. `workerd` reports a Node version, so Baileys uploads through `node:https`; against a closed port the audit saw "Media upload failed on all hosts" and an unhandled rejection. `encryptedStream` writes the whole encrypted file to `/tmp`, which is memory. A real upload from the edge is **unverified**.
- **Events out**: webhooks through Queues (10,000 operations a day, about 3,300 deliveries), one batch per sync.
- **History backfill**: `fetchMessageHistory` per chat, in counts of 50, inside the budget; needs the phone online.
- **More commands**: reactions, edits, revokes, read receipts, typing; groups, profile, archive, pin and mute.
- **Search in scripts newer than Unicode 6.1**: the `unicode61` tokenizer's tables are from Unicode 6.1. A reviewer reported (2026-12-14) that a query word made only of such letters, such as Adlam `𞤀` or Georgian Mtavruli `Ა`, matches nothing and that such messages are not indexed. In local workerd that did not reproduce (**measured**, 2026-12-14): `𞤀` and `Ა` were indexed and found. What failed is case folding: `𞤢` did not find `𞤀`, and `ა` did not find `Ა`. The edge's SQLite is **not verified**. A tokenizer with newer tables, if one is ever asked for, fixes both.
- **Store upkeep**: storage caps, cleanup, stats, and a chat merge if `splitChats` or `unmatchedUpdates` is not near 0. By the plan's own rule the storage part is no longer "if asked": an account at 10,000 messages a day reaches 1 GB in 157 days with `raw` (see [Tables](#tables)).
- **Clients and accounts**: a CLI or MCP server over the REST API; an account registry with a cap.

## What stays unproven

- **A real phone completing a pairing by code.** A real phone completed one pairing on 2026-12-14, by QR code (owner decision 12), so this stays open. The self-test proves the key derivation runs on the edge (see "Durable Object CPU" in [Free tier budget](#free-tier-budget)), not that WhatsApp accepts the result. **Proven on 2026-12-14:** a pairing by QR code completes with a real phone, the session survives a deploy, and WhatsApp accepts the stored session. **Not run:** logout from the page, and the check that the device leaves the phone's list.
- **The CPU and memory of a completed pairing and of a first history sync.** A completed pairing generates and uploads 812 pre-keys in one event (`Socket/socket.js` about 414, `Utils/signal.js` about 32). The 10 ms limit does not apply; the documented 30 s is not measured. The real pairing of 2026-12-14 ran this event, and its CPU was not recorded. PR 7b measures both on the edge.
- **What an account does after a failing `alarm()` runs out of retries.** Alarms fire on the Free plan (**measured**, 2026-12-14, PR 7a's first live check), so no Cron Trigger is needed for the schedule; one is still the planned fallback for an account left with no alarm ([Built in PR 7a](#built-in-pr-7a)).
- **Whether WhatsApp tolerates this client from Cloudflare's network over weeks**, with 96 short connections a day. PR 1 tested only acceptance.
- **Whether WhatsApp delivers everything it queued for a device that is offline most of the time, and for how long.** PR 7a tests gaps up to the longest one it waits for.
- **The sync's no-flag rule on production.** Every production run since be78467 got the flag, so `ended: "quiet"` and its 5 s (`quietWithoutFlagMs`) have run only against the fake.
- **Why the first build's runs never got the flag.** A replay on Baileys' real buffer and a reading of the source did not explain it ([Built in PR 7a](#built-in-pr-7a), "Known limits").
- **Whether closing after the done rule ever loses a message.** The flush before `end()` covers processed events, not a message still being decrypted.
- **Real billed duration and rows per day**, including whether FTS5 shadow rows bill (PR 5 counted them: 1.15 an entry) and whether outbound WebSocket frames bill as requests. PR 7a measures them.
- **What the service sees when a daily allowance runs out**, and whether auth state survives a failed write. The budget stop exists so this never happens.
- **Storage per object**: 1 GB or 10 GB. The plan assumes 1 GB.
- **Baileys sending a text of 40 characters or more from the edge.** The edge's protobuf encoder fails on such a string without `src/wa/buffer-shim.ts` (**measured** on a Preview, 2026-12-14, `protobufLongString`). PR 6 installs the shim (the probe reads `ok: true` in the test pool; the edge with the shim is **inferred**, to be read on the next Preview), and PR 9 proves a long send.
- Also open, each in its section: which form `remoteJidAlt` carries on self-sent stanzas, whether the phone sends `markChatAsRead`, the query string in the invocation log, withholding `inactive` receipts, how long the CDN keeps media, and a media upload from the edge. The rows-written and gateway-CPU numbers rerun with `spikes/free-tier/`; none runs in CI.

## How this plan changed

- **Start.** A faithful port of wacli, checked against the Go code by a fixture oracle, with an always-open socket.
- **2026-12-13.** The owner's decisions above: a scheduled sync (an open WebSocket all day is 10,800 GB-s of the 13,000), logs, service mode, the Free plan (wacli's schema writes 19 to 23 rows a message), Baileys and REST instead of the port, Baileys before custom code.
- **2026-12-13, fact check.** An independent reader checked the plan against the code and Baileys' source, and an audit ran each Baileys replacement on `workerd`. Corrected: the done rule, unread counts, group receipts, the LID design (no merge), search order (time-ordered ids), the budget figure (7 rows a text message), the outbox (cut), PR 3b (now small), and the old plan's single sync pull request (split into PRs 7a, 7b and 7c).
- **2026-12-13, production measurements.** #12's self-test showed a Durable Object on the Free plan running about 1 s of CPU in one event, which closed the CPU-limit question and removed the split-pairing fallback.

- **2026-12-14, PR 5.** The first run of the store's search on 100,000 messages showed the window design could not meet its own budget and give a cursor, so the chat id went into the FTS5 index and the window went away. Running `proto.WebMessageInfo.encode` in the Workers pool showed it fails for any string of 40 characters or more, so a buffer shim joined the other Baileys adjustments. The owner paired a real phone through `/ui`, and PR 2's result and redeploy checks are ticked.
- **2026-12-14, PR 5 review.** Two independent reviews found the store sound and listed defects. The buffer shim stopped being installed until the edge answers a probe; the FTS5 table became contentless after both forms measured the same on every mark; edits stopped reviving revoked messages; times became `EpochMs`; two false claims about ids were corrected; page sizes were bounded; the writes ingest needs were added; chats and contacts got one identity rule. Decisions 6 and 9 now carry numbers.

- **2026-12-14, PR 6.** Building ingest changed one rule of the mapping: unread counts come from the messages it stores, because adding each positive `chats.update` count could not write 0 rows the second time and Baileys' buffer merges the counts lossily. The three notes carried from PR 5's review were settled, `Account` installs the buffer shim, and 100 text messages cost 402 to 410 counted rows for 1 to 5 chats, on the mark and no better.
- **2026-12-14, PR 6 review.** Two reviews ran ingest against Baileys' real event buffer and found it stored wrong data: message times taken from merged receipts and edits, a failed item's counters and chat changes left behind, a live message dropped as history, PLAYED counted unread. The fixes made the tap in `src/wa/emitted.ts` part of ingest's contract, which PR 7a must install. The budget mark moved from a per-message figure to 4 counted rows a message plus 2 per chat per map, because live traffic arrives about one message to a map: about 7,700 text messages a day at one per map, 9,700 to 9,900 batched. A fix round the same day corrected the batched figure, first given as 9,800: it had left out the Signal session row that the one-per-map figure counts.

- **2026-12-14, PR 7a.** Building the sync changed three things. Every socket the `Connection` builds now stores what it receives, because the page's check connection would otherwise have kept dropping the queue it acknowledges. The first failure retries after one interval, not two. And the grouping question was answered by a measurement: ingesting each map as it arrives costs 8 rows a live message against 6.2 for a gap's queue, and a fixed 4 rows a run. The owner also decided the main use (an AI agent over a personal account), asked for an MCP endpoint, and said the pairing was by QR code; PR 8b and decisions 16 and 17 record the first two.

- **2026-12-14, PR 8.** Building the read endpoints changed the proposal in four places. `messages.list` returns its chat, so an agent reading a conversation needs one call, not two. A name costs three rows of reads each, so a page of chats reads 4 a row and a search across many chats about 8 a hit, over the three the plan aimed at; the other way, storing names, costs writes, which are the binding limit. `limit` is rejected outside its range. And the live check's rule that no path holds 7 digits could not hold, because a message id is a time times 1,000,000: the rule skips `msg_` ids.
- **2026-12-14, PR 8 review.** Two independent reviews found the structure sound and the contract not ready for a language model. Times became ISO strings, message ids letters, a message view lost its null and empty fields, every list got one text rule at 2,000 characters, message lists default to 20, names are taken across both contact rows of a person, `chats.lookup` reads Baileys' LID mapping, and every read command has a description. The owner decided OAuth in its own pull request, for every caller (decisions 13 and 14), which replaces the token split of decision 16. Reused ids became a blocker for PR 9, a daily bound on reads became decision 19, and finding a person by name and an inbox read became PR 8a.

`research/` describes wacli and stays as background.

## Rerun the spikes

- `spikes/workerd-baileys/`: the throwaway handshake, schema and crypto spike. Steps: `git clone --depth 1 https://github.com/openclaw/wacli .cache/wacli`, then `npm install && npm run gen`, `npm run dev`, and `curl localhost:8790/qr`, `curl "localhost:8790/sql?n=100000"`, `curl "localhost:8790/crypto?mb=100"`. `/qr` contacts WhatsApp for a pairing ref and pairs nothing.
- `spikes/free-tier/`: rows written, rows per index, the store's budget (`store-budget.test.ts`), and gateway CPU. Its README says how.
