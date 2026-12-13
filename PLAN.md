# Plan: a WhatsApp service on Cloudflare's Free plan

Written 2026-12-13. Baileys `7.0.0-rc14` from npm, Cloudflare documentation fetched the same day.

## What this service is

One Cloudflare Worker and one Durable Object per WhatsApp account. The object links to WhatsApp as a companion device through Baileys, syncs on a schedule and on demand, stores chats, messages and contacts in its own SQLite database, and answers REST calls from that database. It sends only when the deploy is in read-and-send mode. Everything runs on Cloudflare's Free plan.

The project began as a port of the Go CLI wacli. It is not one any more. wacli is no longer the reference, and nothing here aims to match its commands, schema or output.

## At a glance

**What exists** (built, merged, deployed by Workers Builds):

- A Worker with bearer authentication, `GET /v1/version`, `GET /internal/handshake`, and one RPC route, `POST /v1/accounts/:account/commands/:name`, for the three auth commands.
- The `Account` Durable Object: Baileys auth state in SQLite, QR and phone-code pairing, logout, the revoked-session marker; and a server-rendered pairing page at `/ui`.
- Service mode (`read-only` or `read-send`) as a deploy variable checked inside every command, and one structured log line per command, connection attempt and pairing.
- CI with typecheck, lint, tests and a 100% coverage gate. Workers Builds deploys `main` and builds a Preview per pull request.
- A partial port of wacli's store under `src/store/`, wired to nothing. PR 3 removes it.

Live on production, 2026-12-13 (**measured**; on the Free plan, **inferred** from decision 6 below): 10 of 10 handshake canaries passed (PR 1); a QR pairing start (`auth.start`) took about 1.4 s and returned a QR; smoke tests of the pairing page and the API passed; `command`, `connect` and `pairing` lines appeared in `wrangler tail`. A pairing start by code failed there, because the edge refuses PBKDF2 above 100,000 iterations and Baileys asks for 131,072. The fix, a PBKDF2 shim and a self-test in `GET /internal/handshake`, lands with branch `fix-pairing-code-pbkdf2` before PR 3. Nobody has paired a phone yet.

Nothing is stored, synced or sent yet. **Inferred:** any connection made today receives what WhatsApp queued, sends delivery receipts for it, and keeps none of it. Do not connect an account whose messages you need before PR 7a, or pair one whose history you need before PR 7b.

**What comes next**, in landing order:

1. PR 3: remove the wacli port, and read the CPU self-test on production.
2. PR 3b: two small replacements (one from Baileys, one built into `workerd`), and a table of what stays custom and why.
3. PR 4: REST routes, with the auth commands moved onto them and the RPC route removed.
4. PR 5: the lean store.
5. PR 6: ingest, which maps Baileys events to rows.
6. PR 7a: the alarm, `sync_state` and the `sync` command, writing through ingest from the first run.
7. PR 7b: history and the first sync after pairing.
8. PR 7c: connections for commands that need WhatsApp.
9. PR 8: the read endpoints.
10. PR 9: sending text.
11. PR 10: media download on demand.

**What is yours to decide**, each with a default an agent builds if you do not answer (the table below has the details): the endpoint list; service mode as a deploy setting; the sync interval; what `sync` returns; history depth on first pairing; keeping the raw message payload; events out; the daily write budget per account; search order; which messages are not stored; how many accounts; ban risk; no JID, phone number or message text in a URL; and the remaining design details marked **proposal**.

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
8. **Both pairing methods** (earlier). "implement both QR code pairing and a phone number with a code pairing". No fallback may drop either.
9. **A lessons file** (earlier). "keep meaningful things you learn along the way to a markdown file in the repo so it can be used for later work of agents on this repo". That file is `AGENTS.md`.

## Decisions for you

Open. Each row has the default an agent builds if you do not answer.

| # | Question | Default |
|---|---|---|
| 1 | The endpoint list | The table in [Routes](#routes). |
| 2 | Service mode as a deploy setting, or a toggle on the page | Deploy setting, as built. A caller holding only the API token cannot switch sending on. |
| 3 | The sync interval, and where it is set | `SYNC_INTERVAL_MINUTES` in `wrangler.jsonc`, 15 minutes, shared by every account. |
| 4 | What `sync` returns | The `SyncResult` summary. A second call joins a running sync. Every read carries `syncedAt`. |
| 5 | History depth on first pairing | Newest first, up to 5,000 messages or half the day's budget. The rest only through backfill, later. |
| 6 | Keep the raw Baileys payload | Yes, protobuf-encoded, thumbnails removed. Media and poll decryption need it, and a missed field cannot be refetched. |
| 7 | Events out (webhooks) | Out of scope until you ask. |
| 8 | Daily write budget per account | `ROWS_BUDGET` 70,000 of the 100,000, about 10,000 text messages a day. Split it by hand if you run several accounts. |
| 9 | Search order | Newest message first, not by relevance, to stay inside 5 million rows read a day. |
| 10 | Which messages are not stored | Status updates, presence, calls, labels, per-member group receipts, poll votes. |
| 11 | How many accounts | One. The design allows more, with no registry yet. |
| 12 | Ban risk | Pair a secondary number until PR 7a's soak passes. |
| 13 | No JID, phone number or message text in a URL | Opaque ids in paths; phone numbers and search words in `POST` bodies, because Cloudflare logs every URL path. |
| 14 | The other design details marked **proposal** (done-rule timings, backoff, connection reuse, page size, the LID rule) | Built as written, then corrected by the live checks. |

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
| Does Baileys 7's Rust WASM load? | Yes, once `scripts/extract-wasm.mjs` makes it a static import. | Built in. |
| Is Baileys' bundled WhatsApp version current? | No, WhatsApp answers 405; `fetchLatestWaWebVersion()` fixes it. | `src/wa/socket-options.ts` caches it. |
| Is FTS5 fast enough? | 100,000 messages, chat filter: 0.6 to 1.8 s from the chat index, 2 to 8 ms from the FTS index (`+m.chat_id`). | Every search starts from the FTS index. |
| Does media download run? | Baileys' `downloadContentFromMessage` decrypted 100 KB in 14 chunks in the Workers test pool; `node:crypto` decrypted 100 MiB in 85 ms of CPU. | PR 10 uses Baileys' download. |

## Free tier budget

Every limit applies to the whole Cloudflare account, so all WhatsApp accounts on the deploy share it. Daily allowances reset at 00:00 UTC. Figures were read on 2026-12-13 from [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) (modified 2026-11-25), [DO limits](https://developers.cloudflare.com/durable-objects/platform/limits/) (2026-11-13), [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) (2026-12-11), [alarms](https://developers.cloudflare.com/durable-objects/api/alarms/) (2026-11-18), [Observability pricing](https://developers.cloudflare.com/observability/pricing/) (2026-11-11) and the pages in `research/cloudflare-limits.md`.

**What happens at a limit** (**documented**). Durable Objects: "If you exceed any one of the free tier limits, further operations on your Durable Objects may fail with an error." Worker requests: Error 1027 until midnight UTC. Worker CPU: Error 1102 for that request. Logs: ingestion stops until 00:00 UTC. **Inferred:** a sync that reaches the rows-written limit fails its writes, auth key writes included, so the service stops itself before the limit (see [The daily write budget](#the-daily-write-budget)).

| Limit (Free) | Figure | Expected use, one account | Headroom |
|---|---|---|---|
| Worker requests | 100,000 a day | API calls, plus at most 60 page loads per 3-minute pairing | large |
| Worker CPU per request | 10 ms, Error 1102 above it; `limits.cpu_ms` is Paid only | QR page about 1 ms warm, 7 to 9 ms on a cold isolate (**measured** in Node, below) | thin on a cold isolate |
| Subrequests | 50 per request | a few per sync or download (**inferred**) | large |
| DO requests | 100,000 a day; alarms, RPC and WebSocket messages count, incoming WebSocket messages at 20:1 | under 1,000 (**inferred**) | about 100 accounts |
| DO duration | 13,000 GB-s a day, billed at 128 MB | 120 GB-s at a 15-minute interval if a sync lasts 10 s (PR 7a's pass mark); 365 GB-s if it lasts 30 s, like the one measured connection (3.8 GB-s) | 35 to 100 accounts |
| DO CPU per event | 30 s on the limits table, with no plan column; its FAQ says Durable Objects "have the same per invocation CPU limits as any Workers do", which on Free is 10 ms | unmeasured | **unverified**, see [What stays unproven](#what-stays-unproven) |
| SQLite rows written | 100,000 a day; each `setAlarm()` is one; deletes count | see below | **the binding limit** |
| SQLite rows read | 5,000,000 a day | bounded by a limit on every query | large |
| SQLite storage | 5 GB for the account; per object the limits table says 10 GB and its FAQ "1 GB on the Free plan"; at the cap writes fail with `SQLITE_FULL` | PR 5 measures bytes per message | the plan assumes 1 GB per object |
| Alarms | 15 minutes wall time per invocation, at-least-once, 6 retries; availability on Free not stated anywhere | one per sync, under 60 s by the done rule | **unverified** on Free |
| Workers Logs | 0.5 GB ingested a day, 7 days retention | about 400 lines a day at about 1 KB (**guessed** size) | large |
| Excluded | Containers (not on Free), R2 ("an R2 subscription" through a "checkout flow"), Cloudflare Access ("entering your payment details") | none | |

Also within limits, from the same pages: the bundle (6.25 MiB of 64 MiB, **measured**), 4 of 64 environment variables, Cron Triggers (5 per account, 10 ms CPU per run; the fallback if alarms do not run), Queues (10,000 operations a day, about 3,300 deliveries, unused), Workers Builds (3,000 minutes a month) and GitHub Actions (2,000 minutes a month, about 2 per CI run, **inferred** from 66 to 113 s runs).

**Rows written** (**measured** with `cursor.rowsWritten` in the Workers test pool, local `workerd`, 2026-12-13; scripts in `spikes/free-tier/`). "Counted" always means the cursor's count.

| Write | Counted rows |
|---|---|
| A table with no index, one insert | 1 |
| Each secondary or unique index on that table | +1 |
| One external-content FTS5 insert | 1 |
| A chat update of an unindexed column | 1 |
| An upsert or update whose `WHERE` rejects it (nothing changed) | 0 |
| The lean message row (2 indexes) + its FTS5 entry | 4 |
| 100 lean messages + FTS5 entries + one chat update, in one transaction | 401 |

**Not in the cursor's count.** FTS5 shadow rows: one insert into a *plain* FTS5 table added 2, plus segment writes at commit. The store's *external-content* table was not measured; PR 5 measures it. Whether billing counts them is **unverified**. `setAlarm()` has no cursor. Each decrypted message also writes its Signal session (**inferred** at least 1 row), counted once `AuthStore` runs on `Sql` (PR 5).

**One planning figure: 7 budget rows per text message** (**inferred**): 4 counted, the 2-row FTS allowance that `Sql` adds, and 1 Signal session row. A media message without caption is 4. The per-batch chat update now moves `chats_recent` and may cost up to 3 counted rows; PR 5 measures it, and over a batch it adds under 0.1 a message.

| Of `ROWS_BUDGET` 70,000 a day | At 7 budget rows a text message |
|---|---|
| Fixed cost per account at 15 minutes | about 200: 96 `setAlarm()` plus 96 `sync_state` writes (**inferred**) |
| Text messages a day | about 10,000 (14,000 if shadow rows turn out unbilled and the allowance is dropped) |
| First history sync of 5,000 messages (the proposed cap) | about 35,000, plus its chats and contacts |
| Pairing | about 1,000: 812 pre-keys (`INITIAL_PREKEY_COUNT`, `Defaults/index.js`) and the creds |

**Gateway CPU** (**measured** in Node 22, a proxy for `workerd`): `qrSvg` 6.8 to 8.9 ms on its first call and 1.1 ms warm; the account page 2.4 to 3.1 ms, then 1.0 ms; cookie HMAC 0.02 ms. **Inferred:** a fresh isolate drawing the first QR spends 7 to 12 ms of the 10 ms, and a failure costs one 3-second refresh. PR 4 measures it live.

**Verdict per feature** (owner decision 4 asks why if anything cannot run on the Free plan).

| Feature | Verdict | What breaks it, and the answer |
|---|---|---|
| Pairing and its page | Fits, with two risks | The page: above 8 ms p99 in PR 4, the `Account` renders each QR's SVG once and stores it. The object: code pairing spends about 106 ms of CPU in one event and any pairing generates 812 pre-keys in one; see [What stays unproven](#what-stays-unproven). |
| Sync | Fits, with two risks | Alarms on Free are undocumented (fallback: one Cron Trigger). A history chunk may not fit a 10 ms CPU limit. |
| Storing and reading | Fits, bounded | About 10,000 text messages a day per 70,000 budget rows; history only up to a cap; every query and search bounded. |
| Sending text, media download | Fit | Human-paced sends; media fetched from WhatsApp's CDN on each request, with no R2. |
| Media sending | Unknown | See [Later, if asked](#later-if-asked). |
| Several accounts | Fits, with a risk | All accounts share 100,000 rows and 5 GB, each budget a static share: a few ordinary accounts, not 35. |

## The store

PR 5 builds it. It is designed from what Baileys delivers and what the REST endpoints answer, and from nothing else.

### Identity: phone numbers and LIDs

WhatsApp names a person by a LID (`…@lid`) as well as by a phone-number JID (`…@s.whatsapp.net`). What Baileys 7 gives the service (**read from source**):

- A message key has `remoteJid`, plus `remoteJidAlt` (one-to-one) or `participantAlt` (group sender) holding the other form when the stanza carries it (`Utils/decode-wa-message.js` about 177-187).
- A `Contact` has `id` ("ID either in lid or jid format (preferred)", which does not say which form), `lid` and `phoneNumber` (`Types/Contact.d.ts`).
- `lid-mapping.update` carries one `{ lid, pn }` per emit, from notifications and app state (`Socket/messages-recv.js` about 260, `Utils/chat-utils.js` about 806). History chunks carry `lidPnMappings`.
- Baileys stores every mapping it sees in our key store under type `lid-mapping`: the history list before it emits `messaging-history.set` (`Utils/process-message.js` about 263-268), and the alt of every message that has one (`Socket/messages-recv.js` about 1276-1290). So a device paired with history off still learns mappings from messages.
- `signalRepository.lidMapping` reads that store; all its methods are async. `getPNForLID` reads the store only and returns the phone JID with a device suffix (`pnUser:0@s.whatsapp.net`). `getLIDForPN` asks WhatsApp over USync when the store has no answer (`Signal/lid-mapping.js` about 105-200).

**Proposal: one row per chat from its first write, never merged.** A row's `jid` is the form the chat was first seen in and never changes; `alt_jid` holds the other form once known. Every JID passes through `jidNormalizedUser`. Ingest finds a one-to-one chat's row by, in order: `jid` or `alt_jid` equal to `remoteJid`; the same for `remoteJidAlt`; and, when `remoteJid` is a LID, the same for `getPNForLID(remoteJid)`. No match creates the row. A match with a null `alt_jid` gets the other form, when one is known and no other row holds it. Ingest never calls `getLIDForPN`, because a miss there asks WhatsApp. Contacts follow the same rule on `lid` and `pn`. Edits, revokes, reactions and status updates name their target by `key.remoteJid` in either form: the same steps find the chat, then `(chat_id, wa_id)` the message; an update whose target is not stored writes nothing. Group, broadcast and newsletter chats keep their own JID.

**The case it cannot handle.** A chat first seen by phone, then a LID message with no alt from a person Baileys has no mapping for, gives two rows for one person. A later mapping fills neither and the sync line counts it in `splitChats`. **Inferred** rare. If the count is not near 0 in PR 7a's soak, a later pull request adds a merge. In exchange there is no merge to specify: no collisions on `UNIQUE (chat_id, wa_id)`, no moved rows, no id a client holds that disappears.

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
	  status           INTEGER               -- own messages: Baileys' WAMessageStatus
	  reactions        TEXT                  -- JSON, Baileys' reaction list
	  edited_at        INTEGER
	  revoked_at       INTEGER
	  source           TEXT NOT NULL         -- 'live' | 'history'
	  raw              BLOB                  -- proto.WebMessageInfo, encoded, thumbnails removed (proposal)
	  UNIQUE (chat_id, wa_id)
	INDEX messages_chat ON messages (chat_id)  -- holds the rowid, so it serves (chat_id, id) order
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

**Time-ordered message ids** (**proposal**). History arrives newest first, so insertion order is not time order. The id is the message time in seconds × 1,000,000 plus the lowest free `n` for that second, found with one ranged read of the primary key. So id order is time order for chat pages, search and cursors, with no index on `ts`, and ids stay below 2^53 until about 2255. A JavaScript number binds as `REAL`, so PR 5 tests `typeof(id) = 'integer'`.

**Indexes.** `UNIQUE (chat_id, wa_id)` dedupes a repeated message and finds an update's target by key. `messages_chat` serves a chat's page; `chats_recent` serves `GET /chats`. Each index costs one counted row per insert (**measured**); moving an indexed value costs more (**unverified**, PR 5 measures it).

**Cursors.** Opaque base64url of the last row's sort key.

| List | Order | Sort key and cursor |
|---|---|---|
| `GET /chats` | newest activity first | `(last_message_at, id)` on `chats_recent` |
| `GET /chats/:chat/messages` | newest first | `id` on `messages_chat` |
| `POST /messages/search` | newest first | `rowid` of `messages_fts` |
| `GET /contacts` | oldest stored first | `id` (no extra index; sorting by name would cost a row per contact write) |

**The raw payload** (**proposal**: keep it, protobuf-encoded, `jpegThumbnail` removed). Columns hold what an endpoint filters, sorts or lists. `raw` holds the whole message: media download needs its media key and path, Baileys' `getMessage` socket option must return stored messages for retry receipts and poll decryption, and WhatsApp does not send a message twice. It costs storage, not rows.

**Storage.** The plan assumes 1 GB per object, the lower documented figure. PR 5 records here how many days an account takes to reach it at 10,000 messages a day; under a year moves store upkeep out of [Later, if asked](#later-if-asked).

**Not stored** (**proposal**). Presence, calls, labels, the blocklist, per-member group receipts, poll votes, and status updates (`status@broadcast`), which are numerous and served by no endpoint.

### Baileys exports the store uses

Ingest calls these Baileys `7.0.0-rc14` exports and parses no message or JID shapes itself. The audit ran each on `workerd` unless marked.

- JIDs: `jidNormalizedUser`, `jidDecode`, `jidEncode`, `areJidsSameUser`, `S_WHATSAPP_NET`, `isJidGroup`, `isLidUser`, `isPnUser`, `isJidStatusBroadcast`, `isJidNewsletter`. `isJidUser` no longer exists in rc14.
- Content: `normalizeMessageContent`, `extractMessageContent`, `getContentType` give `kind`, `text` and the media columns; `toNumber` reads a `Long` timestamp.
- Updates: `updateMessageWithReaction` for `reactions`; `updateMessageWithReceipt` and `updateMessageWithPollUpdate` if receipts or votes are ever stored.
- Polls and events: `getAggregateVotesInPollMessage`, `getAggregateResponsesInEventMessage`, `decryptPollVote`. Baileys decrypts a vote only when `getMessage` returns the poll, so the store serves `raw` to it.
- Identity: `signalRepository.lidMapping` (**read from source**, not run).
- History: Baileys itself runs `downloadAndProcessHistorySyncNotification` and `processHistoryMessage` and emits `messaging-history.set`.
- The raw payload: `proto.WebMessageInfo.encode` and `decode`.

### Lessons carried from the port

`AGENTS.md` ("Cloudflare Workers and Durable Objects") keeps the SQLite limits that bind every query here: at most 100 bound values (build every `IN` list with `inList`, which PR 3 moves out of `src/store/db.ts`), at most 5 compound terms, numbers bind as `REAL`, expression columns need an alias. Two porting lessons stay too: one limited query per chat read 900 rows where one query over several chats read 180,008, so measure rows read before merging queries; and a default page size needs a test with more rows than the default.

### The daily write budget

**Proposal.** One SQL wrapper, `Sql` in `src/db/sql.ts`, is the only caller of `ctx.storage.sql.exec` for `AuthStore`, the store and `sync_state`. It charges the budget with `rowsWritten` from every cursor after the cursor is consumed, plus 2 for each FTS5 insert as an allowance for shadow rows, plus 1 for each `setAlarm()`. The day's total lives in memory during a run and in `sync_state` (`budget_day`, `budget_rows`) after it, written with the run's own `sync_state` update, so the count costs no extra row. A long run also writes it every 1,000 rows.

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
| `messages.upsert` (`notify` or `append`) | One `messages` row per message, inserted on `(chat_id, wa_id)`, plus its FTS5 entry when it has text and the insert changed a row. The chat is found or created as in [Identity](#identity-phone-numbers-and-lids). Protocol and reaction messages are not stored as rows: Baileys emits each again as `messages.update` or `messages.reaction` (`process-message.js` about 298, 364, 416). |
| `chats.update` | Folded into one write per chat per batch. Baileys emits one per real message with `conversationTimestamp` and `unreadCount: 1` (`process-message.js` about 188-197, 625), and the buffer sums the counts (`Utils/event-buffer.js` about 607-619). So a positive `unreadCount` adds, 0 sets 0, -1 (marked unread on the phone, `Utils/chat-utils.js` about 711) sets at least 1, null changes nothing. `conversationTimestamp` raises `last_message_at`. Name, archive, pin and mute are set, guarded. |
| `chats.upsert`, `chats.delete`, history chats | The chat row; a history chat's `unreadCount` is absolute. |
| `messages.update`: `editedMessage` / REVOKE stub | `text` and `edited_at`, FTS5 entry replaced / `revoked_at` set, `text` cleared, FTS5 entry deleted. |
| `messages.update` with `status` | `status` on a `from_me` target, guarded so only a higher value writes. This covers one-to-one chats. It also fires for incoming messages read on another of the owner's devices, which are ignored (proposal). |
| `message-receipt.update` | Group receipts arrive only here, one per participant (`messages-recv.js` about 1185-1196). A `receiptTimestamp` raises the own message's `status` to `DELIVERY_ACK`, a `readTimestamp` to `READ`, guarded: a sent group message advances when its first member receives or reads it. |
| `messages.reaction` | `reactions` on the target, through `updateMessageWithReaction`. |
| `messages.delete` | `{ keys }`: those rows and FTS5 entries. `{ jid, all: true }`: every message of that chat and its FTS5 entries; the chat row stays. |
| `contacts.upsert`, `contacts.update` | The contact row, found as in [Identity](#identity-phone-numbers-and-lids), guarded so an unchanged contact writes 0 rows (**measured**). |
| `groups.upsert`, `groups.update`, `group-participants.update` | `group_meta` and `name` on the group's chat row: one row per change. |
| `lid-mapping.update` | Fills `alt_jid` and the contact's missing field. |
| `messaging-history.set` | Contacts and chats first, then messages newest first, within the history cap and the budget, `source = 'history'`. |
| `presence.update`, `call`, `labels.*`, `blocklist.*`, `newsletter.*` | Ignored. |

Every write is idempotent. The same event map written twice leaves the same rows and writes 0 rows the second time, so a sync cut by a deploy converges on the next run.

## Sync

PR 7a builds the scheduled and on-demand sync, PR 7b history and the first sync, PR 7c connections for commands. All write through ingest from the first run.

### Lifecycle

1. One idempotent `ensureScheduled()` makes the alarm match the stored state: a paired account has an alarm at `next_sync_at`, any other account none, so an unpaired, pairing or revoked account never connects on its own. It runs after pairing completes, at the end of every run, after `auth.logout`, and in the `Account` constructor inside `ctx.blockConcurrencyWhile`, and writes only when `getAlarm()` differs. An account paired before PR 7a is scheduled by its first request after the deploy (**inferred**).
2. The alarm runs one sync, which connects, writes as events arrive, disconnects when the done rule holds, and sets the next alarm from its outcome.
3. The `sync` command runs the same sync on demand. A `sync` call during a running sync joins it (**proposal**).
4. With PR 7b, the connection that pairing opens becomes the first sync. `SETTLE_MS` and the 30-second settle timer in `src/wa/connection.ts` go away.
5. A deploy, runtime update or placement move ends a running sync with no shutdown hook (**documented**). The next run records `interrupted` and converges.

A thrown alarm is retried up to 6 times (**documented**), so the handler catches every error, records it, and calls `ensureScheduled()` itself.

**The interval** (**proposal**): `SYNC_INTERVAL_MINUTES` in `wrangler.jsonc` `vars` and `previews.vars`, default `"15"`, parsed only by `syncIntervalMs(env)` in `src/wa/sync-interval.ts` (an integer from 1 to 1440; otherwise 15, and the sync line carries `intervalFallback: true`).

### When a sync is done

What Baileys does (**read from source**):

- Baileys asks once for an offline batch of 100 (`Socket/socket.js` about 805-811). Whether the server sends the rest of a longer queue unprompted is **unverified**.
- When the server has sent the queue, Baileys emits `connection.update` with `receivedPendingNotifications: true` (about 832-840): the server finished sending, not Baileys processing. Queued stanzas are processed afterwards, ten at a time, until the socket closes (`Utils/offline-node-processor.js`).
- On the flag, Baileys starts buffering every event (`ev.buffer()`, `Socket/chats.js` about 1072-1078). On a reconnection (`creds.accountSyncCounter > 0`) or with history off, it flushes at once. On the first connection after pairing it holds the buffer until the first history chunk has been processed and the app-state sync is done, then flushes and emits `creds.update` with a new `accountSyncCounter` (`Socket/chats.js` about 991-1004); with no history notification in 20 s it flushes the same way (about 1099-1110). The buffer also flushes itself after 30 s (`BUFFER_TIMEOUT_MS`, `Utils/event-buffer.js` about 34-53).
- `messaging-history.status` with `INITIAL_BOOTSTRAP` complete is emitted when the first bootstrap chunk arrives (`Socket/chats.js` about 937-945), before the RECENT chunks and before the flush. RECENT ends with `complete` at progress 100, or with `paused` 120 s after the last RECENT chunk (`HISTORY_SYNC_PAUSED_TIMEOUT_MS`).
- Baileys sends the receipt for a message (`Socket/messages-recv.js` about 1417) before it emits the message through a buffered function (about 1432). `end()` destroys the buffer without flushing it (`Socket/socket.js` about 472-507, `Utils/event-buffer.js` about 173-191). **Inferred:** a close, deploy or eviction in that window loses a message that WhatsApp counts as delivered.

**The rule** (**proposal**, **guessed** numbers, replaced by PR 7a's measurements):

- Activity is an event map from `ev.process`. While Baileys buffers no map arrives, so silence is not idleness. A sync is done when the flag has arrived, `ev.isBuffering()` is false, and no activity map has arrived for 2 s. A hard deadline of 60 s from the start ends it anyway.
- The first sync after pairing (PR 7b) is done when `messaging-history.status` has arrived with `syncType` RECENT (`complete` or `paused`), the `creds.update` that sets `accountSyncCounter` has arrived, and the quiet rule above holds. The deadline is 5 minutes, above the 120 s pause timer.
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
	  running_trigger        TEXT 'alarm' | 'command' | 'pairing' | 'connect'
	  next_sync_at           INTEGER ms; null when not paired
	  newest_message_at      INTEGER ms
	  budget_day             TEXT, UTC date
	  budget_rows            INTEGER

Each outcome (**proposal**):

| Outcome | When | `consecutive_failures` | Next alarm |
|---|---|---|---|
| `ok` | The done rule, before the deadline | reset to 0 | now + interval |
| `partial` | Deadline or budget first | unchanged | now + interval, or 00:05 UTC after the budget |
| `failed` | No socket, no `open` within `CONNECT_WAIT_MS`, or WhatsApp closed first (not logged out) | +1 | now + interval × 2^failures, capped at 6 hours |
| `failed`, revoked | A `loggedOut` close; the session moves to `revoked` | unchanged | cleared |
| `cancelled` | `auth.logout` ended the run | unchanged | cleared |
| `skipped` | Not paired, pairing, revoked, or budget spent; never connects | unchanged | cleared, or 00:05 UTC for the budget |
| `interrupted` | `running_since` is set at startup: the run died with the old instance | +1, and `interrupted_runs` +1 | now + interval × 2^failures |

`sync` on an unpaired, pairing or revoked account fails with `conflict` without connecting. A logout during a run records `cancelled`, and waiting callers get `conflict`. One alarm per object (**documented**): the sync owns it, and later scheduled work shares it through stored due times.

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
	  splitChats        number
	  newestMessageAt   number | null
	  lastSuccessAt     number | null
	  nextSyncAt        number | null

`failed`, `cancelled` and `skipped` return a command failure after `sync_state` is written: `conflict`, `upstream`, `timeout` or `budget`. `GET /status` reports the stored `sync_state` and the budget, which replaces a separate health command.

The `sync` command's effect is `fetch`. Every run makes WhatsApp tell senders their messages were delivered to this device (see [Sending and the service mode](#sending-and-the-service-mode)), and read-only mode still syncs, because a read-only service that never syncs has nothing to read.

### Commands that need WhatsApp

**Proposal** (PR 7c), for commands with effect `fetch`, `outbound` or `session` that ask for a connection:

- A command reuses the connection of a running sync.
- Without one, it connects, and that connection runs a sync with trigger `connect`: it writes what arrives and updates `sync_state`. A connection never receives without storing.
- After the last such command the connection lingers until the done rule is met, and at least 2 s after a send, for retry receipts. Then it closes.
- `auth.status` loses `connect: true`. The page's "check connection" button calls `sync`.

### History on first pairing

Today the session sets `shouldSyncHistoryMessage` to return false, so a paired device processes no history and no initial LID mappings, and Baileys warns about it (`Socket/socket.js` about 33-36). PR 7b turns it on for `INITIAL_BOOTSTRAP`, `RECENT`, `PUSH_NAME`, `NON_BLOCKING_DATA` and `ON_DEMAND`, and leaves `FULL` and `INITIAL_STATUS_V3` off, with `syncFullHistory: false`.

History is asked for once. The settings (`requireFullSync`, `historySyncConfig`) sit in the registration node, which Baileys sends only while `creds.me` is unset, that is, at pairing (`Socket/socket.js` about 320, `Utils/validate-connection.js` about 77-100, **read from source**). `shouldSyncHistoryMessage` only decides whether Baileys processes what arrives. **Inferred:** a device paired before PR 7b has lost its initial history for good and must be paired again to get it. The node hard-codes `recentSyncDaysLimit: undefined`, so the service cannot ask for less.

**Proposal:** the cap is on writing. Each chunk's messages are written newest first until `HISTORY_MESSAGE_LIMIT` (default 5,000, **guessed**) or half the day's budget; chats and contacts from every chunk are written. Skipped messages come back only through on-demand backfill, `fetchMessageHistory`, which asks the phone (**inferred**: it must be online).

### Cost and offline limits

The only measured connection, an `auth.status` probe up for its 30-second settle, cost about 3.8 GB-s at 128 MB: 365 GB-s a day of 13,000 at a 15-minute interval. A 10-second sync, PR 7a's pass mark, spends 120 GB-s. A pending timer keeps an object billed (**documented**), and Baileys' event buffer sets timers that `end()` clears only in part (`Utils/event-buffer.js` about 34-53 and 141-167). PR 7a measures both.

WhatsApp disconnects linked devices "after 30 days of inactivity" ([About linked devices](https://faq.whatsapp.com/378279804439436/?locale=en_US), fetched 2026-12-13), far beyond any interval. How long it keeps undelivered messages for an offline device is not documented; PR 7a measures it.

## REST API

PR 4 builds the routing layer. Later pull requests add routes.

### Rules

- **One route table**, `ROUTES` in `src/api/routes.ts`: method, path, command name, and the source of each parameter (`path`, `query` or `body`). The router builds the raw parameters and calls `Account.execute`, and the command's valibot schema validates them. A route adds no logic.
- **No JID, phone number or message text in a URL** (**proposal**, decision 13). Cloudflare's invocation log records each request's URL path (**documented**; **inferred** for the query string, so the design assumes it). Paths carry only the account name and opaque store ids (`chat_42`, `msg_1765584000000001`). JIDs travel in bodies. Query parameter names are a closed union (`'cursor' | 'limit' | 'kind' | 'force'`), so adding a phone number to a query string means changing that type.
- **Response bodies.** A list returns `{ items, nextCursor, syncedAt }`, `limit` 50 by default and at most 200, with the cursors from [Tables](#tables). A single item returns `{ item, syncedAt }`. `syncedAt` is the last successful sync, so a caller can see how stale the data is. Any other command returns its result object. `POST /pairing` returns `auth.start`'s result: `{ method: 'qr', qr }` (the QR text, which the client draws), `{ method: 'code', code }`, or `{ method, linking: true }` once the phone has accepted.
- **One error shape**: `{ "error": { "code": "<code>", "message": "<text>" } }`. The status comes from `HTTP_STATUS` in `src/http.ts`: `params` 400, `unauthorized` 401, `forbidden` 403, `not_found` 404, `conflict` 409, `budget` 429, `internal` 500, `upstream` 502, `timeout` 504. `unauthorized`, `not_found` and `budget` are new. `CommandFailure` (`src/commands/define.ts`) gains a variant `{ ok: false, code: 'budget', error, retryAfterSeconds }`, and the router turns it into `Retry-After` (seconds to 00:00 UTC).
- **Bearer authentication** as today (`tokenMatches`). **Logs**: `Account.execute` writes the command line; the gateway adds none, because Cloudflare logs every invocation.

### Routes

All under `/v1/accounts/:account`, except the first two. Every row is a **proposal** (decision 1) unless built.

| Method | Path | Command | Effect | Parameters | PR | Why this shape |
|---|---|---|---|---|---|---|
| GET | `/v1/version` | none | | | built | |
| GET | `/internal/handshake` | none | | | built | |
| GET | `/status` | `auth.status` | session | none | 4 | Carries `sync_state` from PR 7a; no separate health route. |
| POST | `/pairing` | `auth.start` | session | body: `method`, `phone` | 4 | The phone number stays out of the URL. |
| DELETE | `/pairing` | `auth.cancel` (new) | session | none | 4 | The page's rule "cancel only before the phone accepts" (`cancelPairing` in `src/ui/handler.ts`) moves into `Session`. |
| DELETE | `/session` | `auth.logout` | session | query: `force` | 4 | |
| POST | `/sync` | `sync` | fetch | none | 7a | |
| GET | `/chats` | `chats.list` | read | query: `kind`, `cursor`, `limit` | 8 | Groups are chats (`?kind=group`): one id space. |
| POST | `/chats/lookup` | `chats.lookup` | read | body: `phone` | 8 | Phone number to chat, JIDs and contact, from the store. |
| GET | `/chats/:chat` | `chats.get` | read | path: `chat` | 8 | A group includes `group` (subject, description, participants). |
| GET | `/chats/:chat/messages` | `messages.list` | read | path: `chat`; query: `cursor`, `limit` | 8 | |
| POST | `/messages/search` | `messages.search` | read | body: `query`, `chat`, `cursor`, `limit` | 8 | Search words are message content and can be a phone number. |
| GET | `/messages/:message` | `messages.get` | read | path: `message` | 8 | |
| GET | `/contacts` | `contacts.list` | read | query: `cursor`, `limit` | 8 | |
| POST | `/messages` | `messages.send` | outbound | body: `chat` or `phone`, `text`, `replyTo` | 9 | A first message to a number has no chat id yet. |
| GET | `/messages/:message/media` | `media.get` | fetch | path: `message` | 10 | |

The RPC route `POST /v1/accounts/:account/commands/:name` is removed in PR 4, once the three auth commands have routes. The pairing page does not use it: it calls `Account.execute` directly.

**OpenAPI** (**proposal**): not built until a client needs it; the route table and valibot schemas can generate it in one small pull request.

### Search

**Proposal.** A query is split into tokens, and each token is quoted as an FTS5 phrase, so user input cannot form FTS5 syntax or raise a syntax error. Results come newest message first, because message ids are time-ordered:

	SELECT m.* FROM (
	  SELECT rowid FROM messages_fts
	  WHERE messages_fts MATCH ?1 AND rowid < ?2   -- ?2: the cursor, or the largest id
	  ORDER BY rowid DESC LIMIT 1000               -- the scan window
	) f JOIN messages m ON m.id = f.rowid
	WHERE ?3 IS NULL OR +m.chat_id = ?3           -- the chat filter never starts the plan
	ORDER BY m.id DESC LIMIT ?4

The inner query reads at most 1,000 matches whatever the word's frequency, so one call reads about 1,000 FTS rows plus the joined rows (**inferred**; PR 5 measures it). With a chat filter a window can hold fewer than `limit` hits; then `nextCursor` is the last scanned rowid, and the client asks again. **Inferred:** ordering by relevance (`bm25`) scores every match before a limit applies, so a common word would read every matching row against the 5 million a day.

## Sending and the service mode

**Two layers.** Built: `defineCommand` refuses an `outbound` command in read-only mode before it parses parameters (PR 2c). PR 9 adds the second, so a misclassified command still cannot send: `Session` gives any command that needs WhatsApp a narrow `Fetcher` (history and media re-upload requests, `onWhatsApp`), and a `Sender` (`sendMessage`) only to `outbound` commands in `read-send` mode; otherwise it throws `forbidden`. A lint rule allows `import ... from 'baileys'` only under `src/wa/`.

**The first outbound command**, `messages.send`, text only (**proposal**):

- Baileys' `sock.sendMessage(jid, content, options)` sends; the service builds no protobufs. The target is `chat` (a store id) or `phone`; a phone with no stored chat is resolved with Baileys' `onWhatsApp`, and the chat row is created from the answer.
- No outbox table. Baileys emits the sent message as `messages.upsert` (`emitOwnEvents` defaults to true, **read from source**), so ingest stores it with `from_me` set. A failure before transmission is retried once. A failure after transmission may have started returns `upstream` saying delivery is unknown, and is never resent.
- Baileys answers a recipient's retry request through the socket's `getMessage` (`Socket/messages-recv.js` about 1061), which reads `raw` from the store.

**What Baileys sends without any command** (**read from source**; `AGENTS.md` "What Baileys sends on its own" has the lines): presence `unavailable` on every open; a receipt of type `inactive` for every incoming message, so senders may see "delivered" at the next sync; message acknowledgements and retry requests; and, with PR 7b, history and app-state protocol messages to the owner's own devices. Whether the `inactive` receipts can be withheld in read-only mode without breaking delivery is **unverified**; **inferred** not, because WhatsApp keeps redelivering a message that gets no receipt.

## Media on demand

**Proposal.** No R2. `GET /messages/:message/media` runs `media.get` (effect `fetch`, no WhatsApp socket) in the `Account`:

1. Decode the message from `raw` and pass it to Baileys' `downloadMediaMessage` (or its media part to `downloadContentFromMessage`), which fetches the file from WhatsApp's CDN (one subrequest) and decrypts it as it streams (**measured** in the Workers test pool, 100 KB).
2. Stream the decrypted bytes to the client with `Content-Type` and `Content-Length`.
3. Check the HMAC as the bytes pass, with the MAC key from Baileys' `getMediaKeys`. This is the one custom piece: Baileys' download path does not check it (`createHmac` appears only in the upload path of `Utils/messages-media.js`, about 324). On a bad MAC the stream is aborted and the log line says `media_mac`. A file of 1 MiB or less (**guessed**) is buffered and checked first, so it fails cleanly with 502.

There is no archive. Once WhatsApp's CDN has dropped a file, the endpoint returns `not_found`; getting it back needs the socket method `updateMediaMessage` through the phone (later, if asked). How long the CDN keeps media is **unverified**. If a Durable Object event gets 10 ms of CPU, about 11 MiB fits per request (**inferred** from 100 MiB in 85 ms), and `MEDIA_MAX_BYTES` caps downloads.

## Logging

Built in PR 2d (owner decision 2) and documented in `AGENTS.md` ("Logging"): one structured JSON line per command, connection attempt and pairing, written only by `log` in `src/log.ts`, with nothing that identifies a person. PR 7a adds the kinds `sync` and `alarm` and the connection endings `drained`, `deadline` and `budget`; PR 10 adds `media`. A reviewer sends back a new path that does not log through the same helper.

## Build and deploy

- Baileys is pinned to an exact version; a bump reruns the `ws` shim and `scripts/extract-wasm.mjs`, and `npm run test:canary` catches a broken patch. No newer Baileys 7 release than rc14 is available through the npm proxy (checked 2026-12-13).
- Workers Builds deploys `main` and builds a Preview per branch with its own Durable Object namespace. Previews do not inherit production secrets or top-level `vars`: `wrangler.jsonc` repeats them under `previews`. A Durable Object migration cannot be rolled back with `wrangler rollback`.
- No pull request may add a product, binding or setting that needs a paid plan or a payment method. One that adds a product cites its free allowance from Cloudflare's current documentation and adds a row to [Free tier budget](#free-tier-budget). One that writes rows states its rows per message and checks them against the budget.

## Pull requests in landing order

	built:  PR 1 ─> PR 2 ─> PR 2b ─> PR 2c ─> PR 2d
	next:   PR 3 ─┬─> PR 3b ─> PR 4 REST ───────┬─> PR 7a sync ─┬─> PR 7b history
	              └─> PR 5 store ─┬─> PR 6 ingest ┘               └─> PR 7c connections ─┬─> PR 9 send
	                              └─> PR 8 read (also needs PR 4) ───────────────────────┘
	        PR 10 media after PR 8. The live checks of PRs 8 and 10 wait for PR 7a.

- Baileys before custom code (owner decision 7): check `node_modules/baileys/lib/index.d.ts` before writing a helper, keep custom code only where Baileys has nothing equivalent or it cannot run on `workerd`, and write the reason next to it. A reviewer sends back a helper that duplicates a Baileys export.
- PR 8's code can be built beside PRs 6 and 7 on fixture rows. Its live check, and PR 10's, need a synced account with stored `raw`.
- Review-gated before merge: PR 7a (it consumes WhatsApp's queue), PR 7b, and PR 9 (anything that sends).
- Every live check runs against a deployed Worker on the Free plan, driven with `curl`. Every perf check records its baseline first.
- A live check that pairs or sends uses a secondary number, with the owner.

### PR 1: scaffold and handshake canary

- [x] Depends on: nothing.
- [x] Change: a Worker and an `Account` Durable Object with one internal route that opens a Baileys socket and returns whether WhatsApp issued a pairing ref. Every route requires a bearer token.
- [x] Result: `GET /internal/handshake` returns `{"ok":true}`.
- [x] Unit: the `ws` shim against a local WebSocket server.
- [x] Live: deploy, call the route 10 times over an hour. Pass: 10 of 10 return a pairing ref. Result on 2026-12-13: 10 of 10 production calls passed over 61 minutes (366 to 856 ms), and 2 of 2 passed on a CI-built Preview.
- [x] Perf: startup time from the deploy output under 400 ms. Bundle under 10 MiB. Measured at deploy: 36 ms startup, 6.2 MiB bundle.

### PR 2: session and pairing

- [x] Depends on: PR 1.
- [x] Change: Baileys auth state on Durable Object SQLite, QR and phone-code pairing, `auth.status`, `auth.logout`, and a revoked-session marker. Commands declare their parameters as valibot schemas.
- [ ] Result: you pair a phone through the API and `auth status` reports paired. Not shown yet: nobody has paired a real phone. A QR pairing start on production took about 1.4 s and returned a QR.
- [x] Unit: the key store round-trip and rollback; the pairing flow against a fake socket, both methods, the restart after acceptance, both timers, every logout case.
- [ ] Live: pair a secondary number. Redeploy. Pass: `auth status` still reports paired and the socket reconnects without a new QR.
- [ ] Live: run `auth.logout`. Pass: the phone's linked-devices list no longer shows the device. Record what WhatsApp sends back to the `remove-companion-device` request, so a later change can wait for that answer and report `unlink: 'confirmed'` instead of `'requested'`.
- [ ] Perf: none. Record `skip: no hot path`.
- Note: a device paired before PR 7b processes no history, because the session sets `shouldSyncHistoryMessage` to skip it, and WhatsApp offers history only at pairing. Pair with a number you can unlink and pair again after PR 7b.

### PR 2b: pairing UI

- [x] Depends on: PR 2.
- [x] Files: `src/ui/`, `src/account-name.ts`, `src/http.ts`, `src/gateway.ts`, `src/commands/`, `src/account.ts`, `src/wa/session.ts`, `test/ui*.ts`.
- [x] Change: a server-rendered page on the same Worker, with no client JavaScript. The operator signs in with the API token, starts a QR or phone-code pairing, reads a QR (inline SVG, one stroke per run of dark modules) or a code that refreshes by itself with `<meta http-equiv="refresh">`, can cancel a pairing the phone has not accepted, sees the state, checks the connection and logs the device out. Routes are one table with their access level, command and rendering, and one wrapper puts the security headers on every response and turns a thrown error into an error page. A form post counts as same-origin from `Sec-Fetch-Site: same-origin`, or from an exact `Origin` when the browser sends no `Sec-Fetch-Site`. The session is a stateless signed cookie: signing out clears it in that browser only, and rotating the API token ends every session.
- [x] API changes: `auth.status` reports a pairing in progress as `pairing: { stage: 'requesting', method } | { stage: 'offered', offer } | { stage: 'linking' }`. `auth.start` strips spaces, parentheses, dots, hyphens and a leading `+` from `phone`, then requires 7 to 15 digits. `Account.execute` returns a result typed by the command name.
- [x] Unit: sign-in, cookie expiry and tampering, rotated token, the CSRF matrix with the headers browsers send, every page state, cancel at each waiting stage and not after acceptance, a rejected command call, a QR too long to draw, QR decoded back from the rendered SVG, the code flow end to end, phone normalisation in the schema, logout outcomes, escaping, security headers. Coverage of `src/` stays 100%.
- [ ] Live: deploy, open `/ui`, sign in, pair a secondary number by QR and again by code. Pass: the page reaches "Paired" with no manual reload, and "log out this device" removes it from the phone's linked-devices list.
- [x] Fix: the code flow failed in production on 2026-12-13 with `Pbkdf2 failed: iteration counts above 100000 are not supported (requested 131072).` (HTTP 502, `upstream`). Cloudflare's edge caps PBKDF2 at 100,000 iterations and Baileys' pairing-code key needs 131,072. `src/wa/pbkdf2-shim.ts` fixes it, see "Baileys on workerd" in `AGENTS.md`. The live check with a real phone is still open.

### PR 2c: service mode

- [x] Depends on: PR 2b.
- [x] Change: `SERVICE_MODE` (`read-only` or `read-send`) is a deploy variable, repeated under `previews`, and read only by `readServiceMode`. Every command declares an `effect` (`session`, `outbound`, `fetch`, `local`, `read`). The `execute` that `defineCommand` returns reads the mode from its context and, in read-only mode, refuses any effect outside the allow-list (`session`, `fetch`, `local`, `read`) with the failure code `forbidden` (HTTP 403) before it parses parameters. `commandNamed` refuses a name that is not the registry's own key. `GET /v1/version` and the account page show the mode, and a warning for an unrecognized value.
- [x] Unit: the reader for every value shape; the check refusing `outbound` in read-only before parameter parsing and running it in read-send, and running the other four effects in both modes; the registry's name-to-effect table; inherited names such as `constructor` refused; the version and the page in each setting. Four parts were broken on purpose, one at a time, and tests failed for each. Switching `wrangler.jsonc` to `read-send` leaves the suite green, because `vitest.config.ts` pins the test value.
- "A command without an effect does not compile" is enforced by types only. At run time such a command is refused in read-only mode.
- [ ] Live: switch `SERVICE_MODE` to `read-send` in `wrangler.jsonc` on a deployment and deploy. Pass: `GET /v1/version` and the account page change to read and send. Switch it back. Pass: both read only again. Also set the variable in the dashboard, then deploy. Pass: the deploy replaces the dashboard value (expected from Wrangler 4.168's config schema, **unverified**).
- Carried to PR 9: the second layer, so that in read-only mode a command is never handed a socket that can send. Carried to PR 7a: what Baileys sends without a command.

### PR 2d: structured logs

- [x] Depends on: PR 2c.
- [x] Files: `src/log.ts`, `src/account.ts`, `src/account-name.ts`, `src/wa/connection.ts`, `src/wa/session.ts`, `src/ui/handler.ts`, `.oxlintrc.json`, `scripts/lint-config.test.mjs`, `test/log.test.ts`, `test/helpers.ts`.
- [x] Change: the shared log helper from [Logging](#logging). `Account.execute` logs every command. `Connection` reports every connection attempt and `Session` every pairing, and the `Account` logs both. Only `src/log.ts` writes to the console.
- [x] Result: each command call and each connection attempt appears as one JSON line in Workers Logs, with its outcome and duration. Shown on production on 2026-12-13, see the live check below.
- [x] Unit: the exact fields and level of every kind and ending, durations on the fake clock, a command that throws still logs once, a line that cannot be written leaves the command's result unchanged, the redaction table, 100,000 characters redacted under 20 ms, and planted secrets kept out of every line on success and failure paths. Three leaks were planted one at a time, and tests failed for each: parameters appended to an error message, `redact` skipped, the result attached to ok lines.
- [x] Live: deploy, call `auth.status` with and without `connect: true`, and call it with a bad parameter. Pass: three lines in Workers Logs with the right outcomes and durations. Result on production on 2026-12-13: `command`, `connect` and `pairing` lines appeared in `wrangler tail`, successes at log level and an upstream failure at error level. That failure was `auth.start` with `method: code`: `Pbkdf2 failed: iteration counts above 100000 are not supported (requested 131072).`. PR 2b records its fix.
- [x] Perf: none. `skip: one console call per run`. `redact` reads at most 1,000 characters: 100,000 characters took about 0.02 ms in Node 22 on 2026-12-13, where the first version took 1.6 s for 64,000.

### PR 3: remove the wacli port

- [ ] Depends on: the merge of `fix-pairing-code-pbkdf2`.
- [ ] Files: delete `src/store/`, `test/store/`, `test/fixtures/store/`, `tools/` (the Go oracle and its tests). Edit `package.json` (drop the `fixtures` script), `.github/workflows/ci.yml` (drop `tools/fixtures/*.test.mjs`), `vitest.config.ts` (drop the `unit-store` project and its exclude), `.oxlintrc.json` (drop the `*.generated.ts` and `test/fixtures/**` ignores), `AGENTS.md`, `spikes/free-tier/`. Add `src/db/sql.ts` and `test/sql.test.ts`.
- [ ] Change: `inList` moves to `src/db/sql.ts` with its 5,000-value test, and the guard against hand-built `?` lists scans all of `src/`. `AGENTS.md` loses "The store port" and the store rows of "Layout", and keeps the SQLite limits with the new path and the lessons in [Lessons carried from the port](#lessons-carried-from-the-port). The gate loses the Go requirement. `spikes/free-tier/rows-written.test.ts` is reduced to the lean measurements, since it imports `src/store/`.
- [ ] Result: no Go, no generated schema, no store. `grep -rn "src/store\|tools/fixtures\|fixturegen" src test scripts .github package.json vitest.config.ts AGENTS.md` prints nothing.
- [ ] Unit: the gate passes with coverage at 100%. The `inList` test passes from its new path.
- [ ] Live, first: call `GET /internal/handshake` on production and record `pairingKey: { ok, ms, capped }` in [What stays unproven](#what-stays-unproven). `ok: true` proves a Durable Object event may spend about 106 ms of CPU; a request killed for CPU proves the 10 ms limit applies, and the options in that section follow.
- [ ] Perf: none. Record `skip: no runtime change`.

### PR 3b: Baileys replacements and what stays custom

- [ ] Depends on: PR 3.
- [ ] Change, from the audit (each candidate run on `workerd` in the Workers test pool):
	- `linkedNumber` in `src/ui/views.ts` (`jid.split(/[:@]/)[0]`) becomes `jidDecode(jid)?.user`, with a fallback, because `jidDecode('nonsense')` is `undefined`.
	- `deferred()` in `src/wa/connection.ts` becomes `Promise.withResolvers`, which `workerd` has. Not Baileys, the same spirit.
	- Not recommended: the handshake's in-memory key store could use `useMultiFileAuthState` on `/tmp` (works, saves about 18 lines), but Baileys keeps a module-level `fileLocks` map that grows with every call.
- [ ] Kept, with the reason written next to the code, so nobody tries again:

	| Custom code | Why Baileys' version does not serve |
	|---|---|
	| `src/wa/auth-store.ts` | `useMultiFileAuthState` writes to `/tmp`, which on `workerd` is memory private to one Durable Object instance: the file was gone after a restart while the SQLite row survived. Writing outside `/tmp` fails with "operation not permitted". `makeWASocket` already wraps the key store in `addTransactionCapability`. `makeCacheableSignalKeyStore` works, but its NodeCache starts a `setInterval`, and a pending timer keeps the object billed. |
	| Connection and session state | `creds.registered` is never set true in rc14. Only `paired.jid` duplicates `creds.me.id`. `waitForConnectionUpdate` rejects on close and has no settle timer. |
	| The version cache in `src/wa/socket-options.ts` | Baileys has none. `fetchLatestBaileysVersion` reads Baileys' own constant from GitHub, not WhatsApp's live version. |
	| The silent logger | `ILogger` is not exported at the top level, and the default is pino to the console, which breaks the no-console rule. |
	| `src/wa/ws-shim.ts` | Baileys imports `ws` directly; its only hook is an http `agent`. |
	| `scripts/extract-wasm.mjs` | Baileys pins `whatsapp-rust-bridge` 0.5.4, which inlines the WASM. 0.6 alpha loads it with `readFileSync`, so it would still need patching (**inferred**, not run). |
	| `src/wa/pbkdf2-shim.ts` (lands with `fix-pairing-code-pbkdf2`) | Baileys hard-codes `2 << 16` iterations, above the edge's 100,000 cap. |
	| `src/wa/errors.ts` | Baileys' helpers map nodes and socket errors to codes, not messages, and Boom is not re-exported. |
	| `withTimeout` | `promiseTimeout` rejects with a Boom instead of returning a fallback, so no lines are saved. |
	| Phone normalisation in `src/commands/auth.ts` | `jidEncode('+972 50-123', 's.whatsapp.net')` returns the string unvalidated. |
	| The JID pattern in `src/log.ts`, QR rendering, everything that is not WhatsApp protocol | Nothing in Baileys does it; `printQRInTerminal` is removed. |

- [ ] Unit: the existing tests pass unchanged. A test for `linkedNumber` covers a JID with a device suffix and a malformed one. Coverage stays at 100%.
- [ ] Live: none. Record `skip: two local helpers`. The Preview build passes.
- [ ] Perf: none. Record `skip: same calls, same paths`.

### PR 4: REST routes, auth commands moved

- [ ] Depends on: PR 3b.
- [ ] Files: `src/api/routes.ts`, `src/api/router.ts`, `src/gateway.ts`, `src/http.ts`, `src/commands/define.ts`, `src/commands/auth.ts`, `src/commands/registry.ts`, `src/wa/session.ts`, `src/ui/handler.ts`, `test/api*.test.ts`, `test/gateway.test.ts`, `test/service-mode.test.ts`, `AGENTS.md`.
- [ ] Change: the route table and router from [REST API](#rest-api), with the four auth routes. `auth.cancel` is added, and the page's cancel calls it. The error body becomes `{ error: { code, message } }` on every API response, 401 and 404 included, and `budget` carries `Retry-After`. `COMMAND_ROUTE` and its handler are deleted, and `AGENTS.md` "Layout" names the REST routes.
- [ ] Result: `curl -X POST .../v1/accounts/default/pairing -d '{"method":"qr"}'` returns a QR. The old RPC route returns 404.
- [ ] Unit: every route's command and parameter keys exist in its schema; a parameter from the wrong source gets `params`; each error code gives its status, the one shape, and `Retry-After` for `budget`; a malformed store id gives 404; `auth.cancel` at each waiting stage and after acceptance; 401 without the token; the page still pairs and cancels.
- [ ] Live: on a Preview, run `GET /status`, `POST /pairing` with QR, `DELETE /pairing`. Pass: 200, 200, 200, and no invocation log for the Worker shows a path or query with a run of 7 or more digits.
- [ ] Perf: `$workers.cpuTimeMs` in Workers Logs. Pass: p99 under 5 ms on API requests, and p99 under 8 ms on `/ui` pages that draw a QR, over at least 20 cold and warm page loads. Above 8 ms, the `Account` renders the SVG once per QR text and stores it, in this pull request.

### PR 5: the lean store

- [ ] Depends on: PR 3.
- [ ] Files: `src/db/sql.ts` (the counting `Sql` wrapper), `src/store/schema.ts`, `src/store/chats.ts`, `src/store/messages.ts`, `src/store/contacts.ts`, `src/store/search.ts`, `src/store/ids.ts`, `src/wa/auth-store.ts`, `test/store/*.test.ts`.
- [ ] Change: the tables in [The store](#the-store), created in one idempotent schema step beside the auth tables; typed functions to upsert and read each table, resolve a chat or contact by either JID form, and search; time-ordered message ids, opaque ids and cursors; `AuthStore` moved onto `Sql`, so its rows count toward the budget. Nothing calls the store from a command yet.
- [ ] Result: the store answers every query the read endpoints need, on fixture rows.
- [ ] Unit: idempotent upserts, and no FTS5 row for a repeated message; a chat found by `jid`, `alt_jid` and a mapping; a mapping joining two rows fills neither and is counted; edits, revokes and both deletes keep the FTS index equal to `text`; integer ids in time order, for two messages in one second and for history written newest first; search input `"`, `*`, `NEAR(` and `-` neither fails nor changes the query; every row once across pages, with more rows than the default limit.
- [ ] Budget: rows written, counted by `Sql` without the allowance. Pass: a new text message with an existing chat at most 4; 100 text messages in one transaction with one chat update at most 405 (the chat update moves `chats_recent`; record its cost); a media message without caption at most 3; an unchanged contact or chat upsert 0; a new contact at most 3. Also record the shadow rows of one external-content FTS5 insert.
- [ ] Budget: rows read on a 100,000-message fixture. Pass: a page of 50 messages in one chat reads at most 60 rows; a page of 50 chats at most 60; a search for a word in 20,000 messages with `limit` 50 at most 1,100 rows, with and without a chat filter (**guessed** threshold; record the number).
- [ ] Perf: search with a chat filter on 100,000 messages in the test pool. Pass: under 100 ms. Baseline: 2 to 8 ms in the spike.
- [ ] Perf: storage. Record bytes per message from `databaseSize` for 1,000 fixture messages built from real Baileys message shapes, with and without `raw`, and the days to 1 GB in [Tables](#tables).

### PR 6: ingest

- [ ] Depends on: PR 5.
- [ ] Files: `src/ingest/*.ts`, `test/ingest/*.test.ts`, `test/fixtures/events/*.ts`.
- [ ] Change: the mapping in [Ingest](#ingest), as one function that takes the map `ev.process` hands over and writes it in one transaction. The history cap and the budget stop are inputs. Nothing connects.
- [ ] Result: every event type the service stores has a tested mapping, before any sync takes WhatsApp's queue.
- [ ] Unit: constructed events of the exact Baileys 7 types (built with `proto`), at least one per row of the mapping table, plus: a DM first seen by phone then by LID; an edit, revoke and reaction naming the target by the other JID form; own-message status in a DM and through group receipts; summed `chats.update` counts; a history chunk over the cap; `status@broadcast` skipped. The same map written twice writes 0 rows the second time.
- [ ] Budget: rows written per stored message through ingest, in a 100-message map. Pass: at most 4.1 counted per text message.
- [ ] Live: none. Record `skip: nothing connects`. PR 7a proves it against WhatsApp.

### PR 7a: scheduled and on-demand sync

- [ ] Depends on: PRs 4 and 6. Review-gated.
- [ ] Files: `src/wa/sync.ts`, `src/wa/sync-state.ts`, `src/wa/sync-interval.ts`, `src/wa/connection.ts`, `src/wa/socket-options.ts`, `src/wa/session.ts`, `src/commands/sync.ts`, `src/commands/registry.ts`, `src/api/routes.ts`, `src/account.ts`, `src/log.ts`, `wrangler.jsonc`, `test/fake-whatsapp.ts`, `test/sync*.test.ts`.
- [ ] Change: `sync_state`, the `sync` command and `POST /sync`, the alarm handler, `ensureScheduled()`, the done rule for later syncs, the flush before `end()`, the join, the backoff, the budget stop. History stays off. `GET /status` reports `sync_state`. `test/fake-whatsapp.ts` gains `ev.process`, buffering, and helpers to emit the queue flag and deliver events.
- [ ] Result: with no client attached, a paired account syncs on schedule and stores what arrives. `POST /sync` returns fresh state.
- [ ] Unit: the interval parser; the done rule (quiet extended by activity, no end while buffering, the deadline); the flush reaching ingest before `end()`; each outcome row and its alarm time; one socket for concurrent `sync` calls and alarms; `conflict` and `budget` without connecting; `ended: 'budget'` mid-run with every emitted event written; `interrupted` from a stale `running_since`; `ensureScheduled()` idempotent; the alarm handler never throws.
- [ ] Live, first: deploy and let one alarm fire. Pass: the `alarm` log line appears within a minute of `next_sync_at`. If no alarm fires on the Free plan, switch to one Cron Trigger that calls `sync` on each account, and record it here.
- [ ] Live: busy gap. Pair a secondary number, send about 150 messages while it is offline, run one sync. Pass: all 150 stored. If about 100 arrive, record whether the next sync brings the rest.
- [ ] Live: 24-hour soak at the default interval, with one deploy in the middle and a message sent during the deploy. Pass: every alarm ran, every sync but the one the deploy cut recorded `ok`, the cut one recorded `interrupted`, the message is in the store after the next sync, and `splitChats` stays near 0. **If WhatsApp does not deliver everything it queued, stop.**
- [ ] Live: leave the account unsynced for at least 24 hours with messages sent. Pass: the next sync stores all of them.
- [ ] Perf: duration of one sync from the logs after a quiet gap and after the busy gap, and billed GB-s per day from the dashboard. Pass: a quiet-gap sync under 10 s, and so under 120 GB-s a day at 15 minutes. Correct [Cost and offline limits](#cost-and-offline-limits) with the numbers.
- [ ] Perf: no timer outlives `end()`: billed duration over idle intervals minus logged sync durations × 0.125 GB is about 0.
- [ ] Budget: dashboard rows written against the day's logged `rowsWritten`. Above a ratio of 1.5, raise the FTS allowance in `Sql`.

### PR 7b: history and the first sync

- [ ] Depends on: PR 7a. Review-gated.
- [ ] Files: `src/wa/socket-options.ts`, `src/wa/session.ts`, `src/wa/connection.ts`, `src/wa/sync.ts`, `src/ui/`, `test/sync*.test.ts`.
- [ ] Change: [History on first pairing](#history-on-first-pairing) and the first-sync done rule. The pairing connection becomes the first sync. `SETTLE_MS` is deleted.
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

- [ ] Depends on: PRs 4 and 5 for the code; PR 7a for the live check.
- [ ] Files: `src/commands/chats.ts`, `src/commands/messages.ts`, `src/commands/contacts.ts`, `src/commands/registry.ts`, `src/api/routes.ts`, `test/api-read*.test.ts`, `test/service-mode.test.ts`.
- [ ] Change: `chats.list`, `chats.get`, `chats.lookup`, `messages.list`, `messages.search`, `messages.get`, `contacts.list`, each with effect `read` and a route, with the response bodies from [Rules](#rules).
- [ ] Result: a client lists chats, pages through a chat, searches, and finds a chat by phone number, all with JIDs only in bodies.
- [ ] Unit: each route on fixture rows; `not_found` for an unknown or malformed id; `chats.lookup` with typed separators and a number stored as `alt_jid`; group details; cursors stable while new rows arrive.
- [ ] Live: on a Preview with a synced account, call each route. Pass: each returns 200, and no invocation log path holds a run of 7 or more digits.
- [ ] Perf: p50 of `messages.list` under 50 ms at 100,000 messages, from `$workers.wallTimeMs`.

### PR 9: send text

- [ ] Depends on: PRs 7c and 8. Review-gated.
- [ ] Files: `src/wa/session.ts`, `src/wa/sender.ts`, `src/commands/define.ts`, `src/commands/send.ts`, `src/api/routes.ts`, `.oxlintrc.json`, `test/send*.test.ts`, `test/service-mode.test.ts`.
- [ ] Change: [Sending and the service mode](#sending-and-the-service-mode): `Fetcher` and `Sender`, the lint rule on `baileys` imports, `getMessage` from the store, `messages.send` and `POST /messages`, text only.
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
- **Store upkeep**: storage caps, cleanup, stats, and a chat merge if `splitChats` is not near 0.
- **Clients and accounts**: a CLI or MCP server over the REST API; an account registry with a cap.

## What stays unproven

- **Which CPU limit a Durable Object gets on the Free plan**: 30 s per event (the limits table) or 10 ms (its FAQ). The live results recorded no Durable Object CPU time, so they cannot tell the two apart; they show only that the Noise handshake, the WASM load and `initAuthCreds` were not killed. Code pairing derives its key with 131,072 PBKDF2 rounds, about 106 ms of CPU with no I/O, and any completed pairing generates and uploads 812 pre-keys in one event (`Socket/socket.js` about 414, `Utils/signal.js` about 32). The self-test that lands with `fix-pairing-code-pbkdf2` settles it, and PR 3 reads it. If 10 ms applies, both pairing methods stay (owner decision 8): the key derivation and the pre-key generation are split across invocations, chained by an alarm or successive requests, each well under 10 ms, or the owner decides. History chunks, decryption and media then need the same check. If ordinary message decryption does not fit, the service cannot run on the Free plan, and the owner hears why.
- **Whether alarms run on the Free plan.** PR 7a's first live check settles it. Fallback: one Cron Trigger calls `sync` on each account.
- **Whether WhatsApp tolerates this client from Cloudflare's network over weeks**, with 96 short connections a day. PR 1 tested only acceptance.
- **Whether WhatsApp delivers everything it queued for a device that is offline most of the time, and for how long.** PR 7a tests gaps up to the longest one it waits for.
- **Whether closing after the done rule ever loses a message.** The flush before `end()` covers processed events, not a message still being decrypted.
- **Whether a first history sync fits in 128 MB and the CPU limit.** PR 7b tests it once.
- **Real billed duration and rows per day**, including FTS5 shadow rows and whether outbound WebSocket frames bill as requests. PR 5 and PR 7a measure them.
- **What the service sees when a daily allowance runs out**, and whether auth state survives a failed write. The budget stop exists so this never happens.
- **Storage per object**: 1 GB or 10 GB. The plan assumes 1 GB.
- Also open, each in its section: gateway CPU in `workerd`, the query string in the invocation log, withholding `inactive` receipts, how long the CDN keeps media, and a media upload from the edge. The rows-written and gateway-CPU numbers rerun with `spikes/free-tier/`; none runs in CI.

## How this plan changed

- **Start.** A faithful port of wacli, checked against the Go code by a fixture oracle, with an always-open socket.
- **2026-12-13.** The owner's decisions above: a scheduled sync (an open WebSocket all day is 10,800 GB-s of the 13,000), logs, service mode, the Free plan (wacli's schema writes 19 to 23 rows a message), Baileys and REST instead of the port, Baileys before custom code.
- **2026-12-13, fact check.** An independent reader checked the plan against the code and Baileys' source, and an audit ran each Baileys replacement on `workerd`. Corrected: the done rule, unread counts, group receipts, the LID design (no merge), search order (time-ordered ids), the budget figure (7 rows a text message), the outbox (cut), PR 3b (now small), and PR 7 (split in three).

`research/` describes wacli and stays as background.

## Rerun the spikes

- `spikes/workerd-baileys/`: the throwaway handshake, schema and crypto spike. Steps: `git clone --depth 1 https://github.com/openclaw/wacli .cache/wacli`, then `npm install && npm run gen`, `npm run dev`, and `curl localhost:8790/qr`, `curl "localhost:8790/sql?n=100000"`, `curl "localhost:8790/crypto?mb=100"`. `/qr` contacts WhatsApp for a pairing ref and pairs nothing.
- `spikes/free-tier/`: rows written, rows per index, and gateway CPU. Its README says how.
