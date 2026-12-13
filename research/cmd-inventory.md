> This file describes wacli, which this project no longer ports. It stays as background.

# wacli command surface and process model (for a Cloudflare Workers port)

Source: github.com/openclaw/wacli @ 78c5713a5283f366122e1a1aa810e72eb99b05b2, read-only. Scope: `cmd/wacli/*.go` (83 non-test files), `internal/{delegate,lock,out,config,syscontacts,linkpreview,resolve}`. `internal/wa`, `internal/app`, `internal/store` are covered elsewhere; where a claim depends on them it is marked **(app scope)**. Paths below are relative to `cmd/wacli/` unless they start with `internal/`. Version string `0.28.0` (`root.go:19`).

## 0. How the commands were counted

- `AddCommand(` appears on 139 lines in non-test `cmd/wacli` files; `labels.go:64` registers two commands on one line, so there are **140 registration edges**, i.e. 140 non-root nodes + root = 141 nodes.
- Of those, **116 are runnable** (have `RunE`/`Run`): 103 `RunE:` literals + 1 `Run:` (`version.go:13`) + 12 extra nodes built by reusing a factory (archive/unarchive, pin/unpin, mark-read/mark-unread, topic/description, 4 group toggles, 4 participant actions, approve/reject, link/unlink). 129 `&cobra.Command{` literals + 12 reuses = 141, which cross-checks.
- 25 nodes are pure groups (root plus `accounts messages calls send poll polls media contacts "contacts alias" "contacts tags" chats labels groups "groups photo" "groups community" "groups participants" "groups requests" "groups invite" "groups invite link" channels history presence profile store`).
- `auth` and `sync` are both runnable parents (they have children). Each is one row. The table below has 116 rows.

## 1. Command tree

Legend for **Needs**:
- **L** live WhatsApp websocket (`a.Connect`), takes the store `LOCK`.
- **S** local SQLite `wacli.db` only. `S(r)` opens it without the lock (`newApp(..., needLock=false, ...)`), so it runs concurrently with a running `sync`. `S(w)` takes the lock.
- **SS** opens the whatsmeow `session.db` but never connects.
- **C** only `config.yaml`.
- **D** delegates to a running `sync --follow` over the local socket when the store lock is held (`tryDelegateSend`, `send_ipc.go:195`). Kind in parentheses.
- **ro-blocked** = refused under `--read-only`/`WACLI_READONLY` via `requireWritable` (`root.go:206`).

Output: every command honors global `--json` (envelope, see section 2.8). **T** = human table (`tabwriter`, truncated unless `--full` or stdout is not a TTY, `helpers.go:57-63`); **X** = human plain text; **E** = emits command-specific lifecycle NDJSON events on stderr under `--events` (all commands emit the generic `error` event, `root.go:103-111`).

| # | Command | Source | What it does | Needs | Notable flags | Output |
|---|---|---|---|---|---|---|
| 1 | `version` | version.go:11 | Print version | none | | X only (no JSON) |
| 2 | `docs` | docs.go:13 | Print docs URL `https://wacli.sh` | none | | J/X |
| 3 | `doctor` | doctor.go:146 | Diagnose store, lock holder, auth, FTS, heartbeat, last sync | S (+L with `--connect`) | `--connect` (ro-blocked) | J/T |
| 4 | `accounts list` | accounts.go:41 | List accounts in config.yaml | C | | J/T |
| 5 | `accounts add NAME` | accounts.go:81 | Add account (store `accounts/NAME`), then run `auth` for it | C + L (unless `--no-auth`) | all `auth` flags, `--no-auth`; ro-blocked | J/X, E |
| 6 | `accounts use NAME` | accounts.go:170 | Set `default_account` | C | ro-blocked | J/X |
| 7 | `accounts show NAME` | accounts.go:206 | Show one account | C | | J/X |
| 8 | `accounts remove NAME` | accounts.go:229 | Remove from config, keep store dir | C | ro-blocked | J/X |
| 9 | `auth` | auth.go:43 | Pair (QR or phone code) and bootstrap sync (contacts, groups, channels refreshed) | L, lock, unauthed allowed | `--phone`, `--qr-format terminal\|text`, `--follow`, `--idle-exit 30s`, `--download-media`, `--history-days`, `--history-max-per-chat`, `--full-history`, `--history-size-mb`; ro-blocked | J/X, E (`auth_starting`, `qr_code`, `pair_code`, sync events) |
| 10 | `auth status` | auth.go:270 | Is the device paired and not revoked | SS (no lock); `--read-only` path reads `session.db` with raw SQL | | J/X |
| 11 | `auth logout` | auth.go:355 | Logout on WhatsApp, or if `SESSION_REVOKED` just delete local session | L (or local only if revoked) | ro-blocked | J/X |
| 12 | `sync` | sync.go:33 | Connect and store events; in follow mode also serve delegated commands | L, lock | `--once`, `--follow` (default **true**), `--idle-exit 30s`, `--max-reconnect 5m`, `--stale-threshold`, `--presence-mode normal\|quiet`, `--send-spacing`, `--download-media`, `--refresh-contacts/groups/channels`, `--webhook`, `--webhook-secret`, `--webhook-allow-private`, `--webhook-events message,receipt,chat_presence`, `--max-messages`, `--max-db-size`; ro-blocked | J/X, E (most events) |
| 13 | `sync health` | sync_health.go:52 | Nonce probe of the running sync's transport | D only (`sync_health`), never opens store | timeout capped at 5s | J/X |
| 14 | `messages list` | messages_read.go:28 | List stored messages | S(r) | `--chat --sender --cursor --limit --after --before --from-me --from-them --asc --forwarded --starred` | J/T |
| 15 | `messages search <q>` | messages_read.go:121 | FTS5 search, LIKE fallback | S(r) | `--context-before/after --chat --from --cursor --limit --after --before --has-media --type --forwarded --starred` | J/T |
| 16 | `messages starred` | messages_read.go:213 | List starred | S(r) | `--chat --limit --after --before --asc` | J/T |
| 17 | `messages show` | messages_read.go:268 | One message | S(r) | `--chat --id` | J/X |
| 18 | `messages context` | messages_read.go:314 | Messages around an ID | S(r) | `--chat --id --before --after` | J/T |
| 19 | `messages export` | messages_read.go:363 | Page of messages as JSON | S(r) | `--output FILE` (0600) `--chat --cursor --limit --after --before` | J (file or stdout) |
| 20 | `messages changes` | messages_changes.go:16 | Content-free change feed / checkpoint | S(r) | `--since --checkpoint --limit` | J/T |
| 21 | `messages wait` | messages_wait.go:52 | Poll DB every 250 ms for next new message in chats | S(r) | `--chat` (repeatable), `--after` checkpoint, `--exclude-local-sends`; exit code 3 on timeout | J/T, checkpoint on stderr |
| 22 | `messages delete` | messages_delete.go:26 | Revoke for everyone or delete for me | L, no D | `--chat --id --for-me --delete-media --post-send-wait`; ro-blocked | J/X |
| 23 | `messages revoke` | messages_delete.go:150 | Revoke own sent message | L, no D | `--chat --id --post-send-wait`; ro-blocked | J/X |
| 24 | `messages edit` | messages_edit.go:25 | Edit own text within `whatsmeow.EditWindow` | L, D (`edit`/`edit_mentions`) | `--chat --id --message --mention --post-send-wait`; ro-blocked | J/X |
| 25 | `messages edits` | messages_edits.go:13 | Retained previous text versions | S(r) | `--chat --id` | J/T |
| 26 | `messages forward` | messages_forward.go:27 | Forward a stored message | L, no D | `--chat --id --to --pick --post-send-wait`; ro-blocked | J/X |
| 27 | `messages purge` | messages_purge.go:22 | Erase retained payload of a tombstoned message (local only) | S(w) | `--chat --id --dry-run --confirm` (else stdin y/N prompt); ro-blocked | J/X |
| 28 | `calls list` | calls.go:33 | Stored call events | S(r) | `--chat --limit --after --before --asc` | J/T |
| 29 | `send text` | send.go:58 | Send text, link preview, mentions, reply, ephemeral | L, D (`text`) | `--to --pick --message --mention --reply-to --reply-to-sender --no-preview --allow-self --ephemeral --ephemeral-duration --message-escapes --post-send-wait 2s`; ro-blocked | J/X |
| 30 | `send file` | send_file_cmd.go:30 | Image/video/audio/document | L, D (`file`/`voice_metadata`) | `--to --pick --file --filename --caption --mime --as --reply-to --reply-to-sender --ptt --max-size-mb 100 --seconds --waveform --post-send-wait` | J/X |
| 31 | `send sticker` | send_sticker_cmd.go:23 | WebP sticker | L, D (`sticker`) | `--to --pick --file --reply-to --reply-to-sender --post-send-wait` | J/X |
| 32 | `send voice` | send_voice_cmd.go:25 | Voice note (PTT), probes length/waveform with ffprobe/ffmpeg | L, D (`voice`/`voice_metadata`) | `--to --pick --file --mime --reply-to --reply-to-sender --seconds --waveform --post-send-wait` | J/X |
| 33 | `send react` | send_react_cmd.go:28 | React / remove reaction | L, D (`react`) | `--to --id --reaction --sender --post-send-wait` | J/X |
| 34 | `send location` | send_location_cmd.go:49 | Location pin | L, D (`location`) | `--to --pick --latitude --longitude --name --post-send-wait` | J/X |
| 35 | `send contact` | send_contact_cmd.go:51 | vCard | L, D (`contact`) | `--to --pick --name --phone --org --vcard --post-send-wait` | J/X |
| 36 | `send poll` | send_poll_cmd.go:43 | Create poll | L, D (`poll`) | `--to --pick --question --option --multi --ephemeral --post-send-wait` | J/X |
| 37 | `send status` | send_status_cmd.go:37 | Post to `status@broadcast` (text or media) | L, D (`status`) | `--message --file --mime --background-color --font --post-send-wait` | J/X |
| 38 | `send select` | send_select_cmd.go:74 | Tap a stored button / list row | L, D (`button_list_select`) | `--to --pick --id --label --button-id --index --type --sender --post-send-wait` | J/X |
| 39 | `poll vote` | poll_cmd.go:71 | Vote on a stored poll | L, D (`poll_vote`) | `--to --pick --id --option --sender --post-send-wait` | J/X |
| 40 | `poll show` | poll_cmd.go:448 | Poll question, options, tallies | S(r), unauthed ok | `--to --pick --id` | J/X |
| 41 | `polls list` | poll_cmd.go:632 | Polls stored locally | S(r), unauthed ok | `--chat --pick --limit` | J/T |
| 42 | `media download` | media.go:240 | Exact media: local verified cache, else CDN download, else (writable) phone re-upload | S(r) cache; `--read-only`: plain HTTPS CDN fetch + decrypt, no WA session; writable: L or D (`media_download`) | `--chat --id --output --retry-on-phone --max-size-mb 100` (max 2048) | J/X |
| 43 | `media backfill` | media.go:149 | Download all missing media | L, no D | `--chat --limit --workers 4` | J/X, E |
| 44 | `media retry` | media.go:36 | Ask phone to re-upload expired media | L, no D | `--chat --limit --batch --wait --before --type` | J/X, E |
| 45 | `contacts search <q>` | contacts.go:33 | Search local contact metadata | S(r) | `--limit` | J/T |
| 46 | `contacts show` | contacts.go:77 | One contact | S(r) | `--jid` | J/X |
| 47 | `contacts resolve <id>...` | contacts_resolve.go:33 | LID<->phone mapping | S(r), forced read-only | | J/T |
| 48 | `contacts check <phone>...` | contacts_check.go:17 | IsOnWhatsApp lookup | L, D (`contacts_check`) | ro-blocked | J/X |
| 49 | `contacts refresh` | contacts.go:130 | Copy contacts from whatsmeow session store into wacli.db | SS + S(w), no network | ro-blocked | J/X |
| 50 | `contacts import-system` | contacts_import_system.go:28 | Import display names from macOS Contacts (Swift) or JSON/NDJSON file into local `system_name` | S(w) (S(r) with `--dry-run`) | `--dry-run --clear --input FILE` | J/T |
| 51 | `contacts save` | contacts_save.go:32 | Save/rename contact in the WhatsApp account (app-state) | L, D (`contacts_save`) | `--jid --name --first-name --account-wide --phonebook` | J/X |
| 52 | `contacts alias set` | contacts.go:185 | Local alias | S(w) | ro-blocked | J/X |
| 53 | `contacts alias rm` | contacts.go:218 | Remove alias | S(w) | ro-blocked | J/X |
| 54 | `contacts tags add` | contacts.go:261 | Local tag | S(w) | ro-blocked | J/X |
| 55 | `contacts tags rm` | contacts.go:294 | Remove tag | S(w) | ro-blocked | J/X |
| 56 | `chats list` | chats.go:48 | Stored chats | S(r) | `--query --limit --archived/--no-archived --pinned/--no-pinned --muted/--no-muted --unread/--no-unread` | J/T |
| 57 | `chats show` | chats.go:120 | One chat | S(r) | `--jid` | J/X |
| 58 | `chats archive` | chats_state.go:30 | Archive (app-state) | L, D (`chat_state`) | `--chat --pick` | J/X |
| 59 | `chats unarchive` | chats_state.go:30 | Unarchive | L, D (`chat_state`) | `--chat --pick` | J/X |
| 60 | `chats pin` | chats_state.go:49 | Pin | L, D (`chat_state`) | `--chat --pick` | J/X |
| 61 | `chats unpin` | chats_state.go:49 | Unpin | L, D (`chat_state`) | `--chat --pick` | J/X |
| 62 | `chats mute` | chats_state.go:65 | Mute | L, D (`chat_state`) | `--chat --pick --duration` (0 = forever) | J/X |
| 63 | `chats unmute` | chats_state.go:81 | Unmute | L, D (`chat_state`) | `--chat --pick` | J/X |
| 64 | `chats mark-read` | chats_state.go:100 | Mark read via app-state, or send read receipts | L, D (`mark_read`/`mark_read_through`/`mark_read_receipts`) | `--chat --pick --through-message-id --receipts` (up to 100 unread) | J/X |
| 65 | `chats mark-unread` | chats_state.go:100 | Mark unread | L, D (`mark_read` with read=false) | `--chat --pick` | J/X |
| 66 | `chats cleanup` | chats_cleanup.go:22 | Delete old chats locally | S(w) | `--days 365 --jid --dry-run --confirm`; ro-blocked | J/X |
| 67 | `labels list` | labels.go:13 | Observed WhatsApp Lists | S(r) | | J/T |
| 68 | `labels show` | labels.go:37 | Chats/messages in a List | S(r) | `--id` | J/T |
| 69 | `groups create` | groups_admin.go:20 | Create group (optionally community/linked) | L, D (`group_create`) | `--name --user --announce-only --locked --join-approval --community --linked-parent` | J/X |
| 70 | `groups list` | groups_refresh_list.go:70 | Known groups | S(r) | `--query --limit` | J/T, E (`warning`, `groups_refresh_list.go:97`) |
| 71 | `groups refresh` | groups_refresh_list.go:16 | Fetch joined groups live | L, no D | ro-blocked | J/X |
| 72 | `groups info` | groups_info_rename.go:18 | Fetch group info live, persist | L, no D | `--jid`; ro-blocked | J/X |
| 73 | `groups rename` | groups_info_rename.go:86 | Rename | L, no D | `--jid --name` | J/X |
| 74 | `groups leave` | groups_info_rename.go:136 | Leave | L, no D | `--jid` | J/X |
| 75 | `groups topic` | groups_admin.go:75 | Set description | L, no D | `--jid --text` | J/X |
| 76 | `groups description` | groups_admin.go:75 | Alias of `topic` (same factory, `groups.go:16`) | L, no D | `--jid --text` | J/X |
| 77 | `groups announce-only` | groups_admin.go:121,150 | Only admins send | L, no D | `--jid --on/--off` | J/X |
| 78 | `groups locked` | groups_admin.go:127,150 | Only admins edit info | L, no D | `--jid --on/--off` | J/X |
| 79 | `groups join-approval` | groups_admin.go:133,150 | Admin approval to join | L, no D | `--jid --on/--off` | J/X |
| 80 | `groups admin-add` | groups_admin.go:139,150 | Only admins add members | L, no D | `--jid --on/--off` | J/X |
| 81 | `groups photo set` | groups_photo.go:32 | JPEG/PNG, center-crop, resize <=640 px | L, no D | `--jid --file` | J/X |
| 82 | `groups photo remove` | groups_photo.go:60 | Remove picture | L, no D | `--jid` | J/X |
| 83 | `groups community groups` | groups_community.go:45 | List a community's groups live | L, no D (takes lock, not ro-blocked) | `--community` | J/T |
| 84 | `groups community link` | groups_community.go:92 | Move group into community | L, no D | `--community --jid` | J/X |
| 85 | `groups community unlink` | groups_community.go:92 | Remove group from community | L, no D | `--community --jid` | J/X |
| 86 | `groups participants list` | groups_participants.go:31 | Local participant snapshot | S(r) | `--jid` | J/T |
| 87 | `groups participants add` | groups_participants.go:84 | Add | L, no D | `--jid --user` | J/X |
| 88 | `groups participants remove` | groups_participants.go:84 | Remove | L, no D | `--jid --user` | J/X |
| 89 | `groups participants promote` | groups_participants.go:84 | Promote | L, no D | `--jid --user` | J/X |
| 90 | `groups participants demote` | groups_participants.go:84 | Demote | L, no D | `--jid --user` | J/X |
| 91 | `groups requests list` | groups_admin.go:241 | Pending join requests (live) | L, no D (not ro-blocked) | `--jid` | J/T |
| 92 | `groups requests approve` | groups_admin.go:290 | Approve | L, no D | `--jid --user` | J/X |
| 93 | `groups requests reject` | groups_admin.go:290 | Reject | L, no D | `--jid --user` | J/X |
| 94 | `groups invite link get` | groups_invite_join.go:35 | Get invite link | L, D (`group_invite_link`); ro-blocked even though it reads (`:68`) | `--jid` | J/X |
| 95 | `groups invite link revoke` | groups_invite_join.go:51 | Reset invite link | L, D (`group_invite_link` + `group_reset_invite`) | `--jid` | J/X |
| 96 | `groups join` | groups_invite_join.go:111 | Join by invite code | L, no D | `--code` | J/X |
| 97 | `groups prune` | groups_prune.go:24 | Remove old/left groups locally | S(w) | `--days --left-only --include-active --dry-run --confirm` | J/X |
| 98 | `channels list` | channels.go:30 | Subscribed channels (live), updates local chats | L, no D; ro-blocked | | J/T |
| 99 | `channels info` | channels.go:88 | Channel info (live) | L, no D | `--jid` | J/X |
| 100 | `channels join` | channels.go:153 | Follow by invite | L, no D | `--invite` | J/X |
| 101 | `channels leave` | channels.go:207 | Unfollow | L, no D | `--jid` | J/X |
| 102 | `history coverage` | history.go:36 | Per-chat archive coverage | S(r), unauthed ok | `--chat --query --kind --limit --include-blocked --only-actionable` | J/T |
| 103 | `history fill` | history.go:82 | Plan multi-chat backfill; **only `--dry-run` is accepted** (`history.go:85-86`) | S(r) | `--dry-run --chat --query --kind --limit` | J/T |
| 104 | `history backfill` | history.go:137 | On-demand history request to the phone for one chat | L, lock, no D | `--chat --count --requests --wait 60s --idle-exit 5s --before` | J/X, E |
| 105 | `presence subscribe` | presence.go:35 | Ask for contact presence, print first answer | L, D (`presence_subscribe`, bypasses queue) | `--to --wait 10s` (0 needs running sync) | J/X |
| 106 | `presence typing` | presence.go:148 | Send composing | L, D (`presence`) | `--to --media` | J/X |
| 107 | `presence paused` | presence.go:164 | Send paused | L, D (`presence`) | `--to` | J/X |
| 108 | `profile set-picture <img>` | profile.go:46 | Set own picture, resize <=640 px | L, no D | | J/X |
| 109 | `profile remove-picture` | profile.go:92 | Remove own picture | L, no D | | J/X |
| 110 | `profile set-about <text>` | profile.go:122 | Set About | L, no D | | J/X |
| 111 | `profile set-name <name>` | profile.go:155 | Set push name | L, no D | | J/X |
| 112 | `profile picture-info` | profile.go:190 | Picture metadata for a JID | L, D (`profile_picture_info`, bypasses queue); ro-blocked | `--jid --preview --existing-id` | J/X |
| 113 | `profile get-about` | profile.go:226 | Another user's About | L, no D; ro-blocked | `--jid` | J/X |
| 114 | `profile business` | profile.go:262 | Business profile | L, no D; ro-blocked | `--jid` | J/X |
| 115 | `store cleanup` | store_cleanup.go:20 | Delete old local data | S(w) | `--days --dry-run --confirm` | J/X |
| 116 | `store stats` | store_stats.go:14 | Store statistics | S(r) | | J/X |

Global flags (`root.go:71-78`): `--store`, `--account` (mutually exclusive, `root.go:166-168`), `--json`, `--full`, `--events`, `--timeout 5m` (non-sync), `--lock-wait 0`, `--read-only`.

## 2. Process model

### 2.1 Store resolution and per-account homes
- Order (`root.go:157-186`): `--store` > `--account NAME` (looked up in config.yaml) > `$WACLI_STORE_DIR` > `default_account` from config.yaml > platform default. Result is made absolute.
- Platform default (`internal/config/config.go:61-71,248-261`): `~/.wacli` on non-Linux; on Linux `$XDG_STATE_HOME/wacli`, else `~/.local/state/wacli`, except a legacy `~/.wacli` is kept if it exists and the XDG one does not.
- Config path: `$WACLI_CONFIG`, else `<DefaultBaseDir>/config.yaml` (`config.go:73-78`). `DefaultBaseDir` deliberately ignores `WACLI_STORE_DIR` (`config.go:58-60`).
- config.yaml schema (`config.go:30-38`): `default_account`, `accounts: {name: {store, label}}`. Strict YAML (`KnownFields(true)`, `config.go:100`). Names match `^[A-Za-z0-9][A-Za-z0-9._-]*$` (`config.go:28`). Store paths may not contain `?` or `#` (they become SQLite URIs, `config.go:125`). Relative stores resolve against the config file's directory (`config.go:241-246`); `accounts add` uses `accounts/<name>` (`config.go:237-239`, `accounts.go:107`). Saved atomically via temp file + rename, mode 0600 (`config.go:151-193`).
- Config edits are serialized with `lock.AcquireWithTimeout` on `filepath.Dir(configPath)` (`accounts.go:275-286`), i.e. a `LOCK` file in the config directory. **Inferred:** with defaults, that directory is the default store directory, so `accounts add/use/remove` contends with a `sync` running on the default (non-account) store.
- Each account is a fully separate store directory (own `wacli.db`, `session.db`, `LOCK`, socket). There is no multi-account process; one `sync` per store.

### 2.2 Files in a store directory
`wacli.db` (app DB), `session.db` (whatsmeow device/keys), `LOCK` (flock, contents `pid=..\nacquired_at=..`, `internal/lock/lock.go:46-49`), `.send.sock` (Unix delegate socket, `internal/delegate/transport_unix.go:15-17`), `HEARTBEAT` (app scope, written by follow at most once per minute per docs/sync.md:63), `SESSION_REVOKED` marker (app scope, `internal/app/session_state.go:16`), `.last-send-at` (`send_helpers.go:23`), `media/<chat>/<msg>/...` (app scope, `internal/app/media.go:132`).

### 2.3 Store lock
- `internal/lock/lock.go:22-52`: open `<store>/LOCK`, `flock(LOCK_EX|LOCK_NB)` (`lock_unix.go:11-13`); contention returns an error wrapping `ErrLocked`. Windows uses `windows.LockFileEx` (`lock_windows.go:13-15`).
- `--lock-wait D` polls every 100 ms up to D (`lock.go:54-87`); timeout still wraps `ErrLocked`, so delegation can follow.
- `newApp(ctx, flags, needLock, allowUnauthed)` (`root.go:121-149`) is the single gate. Read commands pass `needLock=false` and open SQLite while `sync` writes (concurrent reader). Writers and every live command pass `true`.
- `lock.Probe` (`lock.go:93-119`) is used by `doctor --read-only` to test the lock without holding it.

### 2.4 `sync` modes
- `sync.go:81-88`: `--once` -> once; else `--follow` (default **true**, `sync.go:144`) -> follow; `--follow=false` -> once. So bare `wacli sync` runs forever.
- `AllowQR: false` (`sync.go:111`): sync never pairs; requires prior `auth` (`EnsureAuthed`, `sync.go:77`).
- Once mode exits after `--idle-exit` (30s) of idle. `--max-reconnect` (5m, 0 = unlimited) bounds reconnect attempts. `--stale-threshold` must be 1s..<`MaxStaleThreshold()` (2m20s per help text, `sync.go:54-63`).
- The delegate server is started only in follow mode, and only after connect (`AfterConnect`, `sync.go:96-106`). `sync --once` holds the lock but serves no socket.
- Storage caps abort sync (see section 4).
- Webhooks (`--webhook URL`, HMAC-SHA256 in `X-Wacli-Signature` with `--webhook-secret`, private addresses refused unless `--webhook-allow-private`) are implemented in app scope; flags `sync.go:154-157`, validation `sync.go:44-53`.

### 2.5 One-shot commands and delegation (IPC)
Flow for every D command (example `send.go:83-110`):
1. `newApp(..., needLock=true)`. If it succeeds, the command connects its own websocket, does the work, waits `--post-send-wait` (default 2s, `send_helpers.go:21`) so retry receipts can be served, and exits.
2. If it fails with `ErrLocked`, `tryDelegateSend` (`send_ipc.go:195-207`) dials the socket. If the dial fails (no follow process), the original lock error is returned. Any other error after a successful dial is returned as is (no local fallback).

Transport (`internal/delegate`):
- Unix: `net.Dial("unix", <store>/.send.sock)`; listener removes a stale socket file only if it is a socket, chmods 0600 (`transport_unix.go:19-47`).
- Windows: named pipe `\\.\pipe\wacli-send-<sha256(lowercased abs evalSymlinks store path)>` with DACL limited to the current user SID (`transport_windows.go:15-50`).

Wire format: one JSON object per connection each way, `json.Encoder` (newline-terminated). Request struct `sendDelegateRequest` (`send_ipc.go:34-104`, fields `version`=1, `kind`, `to`, `pick`, `message`, `file` (a **local path**), `timeout_ms`, `deadline_unix_ms`, `post_send_wait_ms`, etc.). Response `sendDelegateResponse` (`send_ipc.go:106-137`, `ok`, `error`, `sent`, `to`, `id`, warnings, typed payloads). Kinds dispatched in `executeDelegatedSend` (`send_ipc.go:410-479`): `sync_health, profile_picture_info, status, media_download, text, file, voice, voice_metadata, sticker, react, location, contact, poll, poll_vote, button_list_select, presence, presence_subscribe, edit, edit_mentions, mark_read, mark_read_through, mark_read_receipts, contacts_check, chat_state, contacts_save, group_create, group_invite_link`. Unknown kinds are rejected ("unsupported send kind"), which the CLI turns into "restart sync after upgrading" hints.

Server scheduling (`send_ipc.go:215-391`):
- One `sendSlot` (capacity 1) serializes all message-like kinds and group create/invite, plus mark-read and contacts check.
- `media_download` uses a separate `mediaSlot`; a client disconnect cancels it (`:292-322`).
- `chat_state` and `contacts_save` bypass the send slot and pacing (app-state coordinator owns them, `:323-333`).
- `presence_subscribe`, `profile_picture_info`, `sync_health` bypass queue and pacing (`:334-344`).
- Budget: `min(now+timeout_ms (default 5m), caller deadline)` minus a reply margin of `min(500ms, remaining/10)` (`:269-290`). A request still queued or still pacing at the deadline is refused with "it was not sent" (`:346-381`). Errors after dispatch that are context errors become "may still have gone through; check before retrying" (`:393-401`).
- Client side: a read timeout after the request was written returns "no reply ... the <kind> may still have gone through, so check before retrying" (`send_ipc.go:175-186`).

### 2.6 `auth` flows
- `runAuth` (`auth.go:83-139`): requires writable; validates flags; sets global history-sync limits **before** pairing (`auth.go:95-96`); takes the lock with `allowUnauthed=true`; refuses if `SESSION_REVOKED` exists (`auth.go:106-108,141-150`); runs `Sync` in bootstrap mode (or follow with `--follow`) with `AllowQR: true` and refreshes contacts, groups and channels.
- QR: `--qr-format terminal` renders a half-block QR on stderr (`qrterminal`), `text` prints the raw code on stdout (conflicts with `--json`, `auth.go:157-159`). With `--events`, a `qr_code` event replaces the terminal QR (`auth.go:233-251`).
- Phone pairing: `--phone` must be an international number (`auth.go:205-218`); the 8-char code goes to stderr or a `pair_code` event (`auth.go:253-266`). Process must keep running until linked.
- Revoked-session recovery: app scope writes `SESSION_REVOKED` when WhatsApp logs the device out. Then `auth` and `auth status` treat it as unauthenticated, and `auth logout` deletes `session.db` locally and clears the marker without connecting (`auth.go:370-381`). The user must then re-run `auth`.
- History limits: `--history-days`, `--history-max-per-chat`, `--full-history`, `--history-size-mb` (needs `--full-history`), each bounded to uint32 (`auth.go:175-203`).

### 2.7 Signals and terminal
- `signalContextWithEvents` (`signal.go:13-44`) for `sync`, `auth`, `history backfill`, `messages wait`, bulk `media`: first SIGINT/SIGTERM cancels the context (graceful), second calls `os.Exit(1)`. Each emits a `signal` event with `action: shutdown|force_quit` under `--events`.
- Other commands use only `--timeout` contexts (`root.go:213-218`).
- SIGPIPE is ignored so stdout EPIPE is handled as success (`output_signals_unix.go:11`, `internal/out/out.go:21-23`).
- TTY checks: `isTTY()` (stdout) controls table truncation; `isInteractive()` (stdin and stderr) enables the recipient picker prompt (`helpers.go:13-19`, `recipient.go:63-68`).

### 2.8 Output and events contract (`internal/out`)
- Success JSON: one line `{"success":true,"data":<payload>,"error":null}` on **stdout** (`out.go:9-25`).
- Error JSON: `{"success":false,"data":null,"error":"msg"}` written to **stderr** (`root.go:103-111` passes `os.Stderr` to `out.WriteError`). With `--events`, errors are instead an NDJSON `error` event on stderr, and no envelope is written.
- Human errors are sanitized (`out.SanitizeHuman`, strips control/escape sequences, `sanitize.go:8`).
- Events: NDJSON on stderr, `{"event":name,"data":{...},"ts":<unix ms>}`, mutex-serialized (`events.go:17-54`). Emitted in cmd scope: `error`, `signal`, `auth_starting`, `qr_code`, `pair_code`, `warning`. App scope emits many more (`progress`, `connected`, `disconnected`, `reconnecting`, `stale`, `stream_replaced`, `logged_out`, `idle_exit`, `history_sync`, `offline_sync_preview/completed`, `backfill_*`, `media_*`, `presence`, `chat_presence`, and ~20 `warning` subtypes). The libsignal logger is also routed to this writer (`root.go:66-68`).
- Exit codes: 0 ok, 1 any error, **3** for `messages wait` timeout (`messages_wait.go:16-24`, `main.go:17`).

## 3. OS-bound pieces

| Piece | Where | Used for | Commands affected |
|---|---|---|---|
| Local filesystem store dir with 0600/0700 files | `internal/lock`, `internal/config`, `fsutil` | `wacli.db`, `session.db`, `LOCK`, markers, media cache | all except `version`, `docs`, `sync health` |
| `flock` / `LockFileEx` | `internal/lock/lock_unix.go:11-21`, `lock_windows.go` | single-writer store lock; config lock | every writer, `accounts add/use/remove`, `doctor` |
| Unix domain socket / Windows named pipe | `internal/delegate/*` | delegation from one-shot CLI to `sync --follow` | all D rows, `sync`, `sync health` |
| OS signals SIGINT/SIGTERM, SIGPIPE | `signal.go`, `output_signals_unix.go` | graceful stop, force quit, broken pipe | `sync`, `auth`, `history backfill`, `messages wait`, `media backfill/retry` |
| Terminal (TTY detection, half-block QR, stdin prompts) | `helpers.go:13-19`, `auth.go:247-248`, `recipient.go:63`, `messages_purge.go`, `chats_cleanup.go`, `store_cleanup.go`, `groups_prune.go` | QR display, table truncation, ambiguous-recipient picker, y/N confirmation without `--confirm` | `auth`, `accounts add`, all `--to`/`--chat` name resolution, purge/cleanup/prune |
| `ffprobe`, `ffmpeg` external binaries | `send_file.go:590-612,642,667` | voice-note duration (ceil seconds) and 64-level waveform from 16-bit PCM; missing binary = warning, send proceeds without metadata | `send voice`, `send file --ptt`, delegated voice in the sync process |
| macOS Contacts via `swift` (or `xcrun swift`) running an embedded Swift script | `internal/syscontacts/darwin.go:20-36,101-105`, `contacts_export.swift` | read address book names/phones (requests Contacts permission); non-darwin returns an error unless `--input` | `contacts import-system` |
| CGO (mattn/go-sqlite3) | `cgo_required.go` forces a build error when CGO is off; `go.mod` | SQLite with FTS5 | everything touching a DB |
| Local file paths as send input | `send_ipc.go:55`, `send_file_cmd.go:62`, `media_roots.go` | uploads read from disk; delegated requests carry an absolute path that the **sync process** opens | `send file/voice/sticker/status`, `groups photo set`, `profile set-picture` |
| Outbound HTTP with custom DNS/IP filtering | `internal/linkpreview/linkpreview.go:84-235` | link preview HTML (1 MiB) and og:image (5 MiB) fetch, SSRF guard by resolved IP | `send text` |
| Direct CDN download + decrypt | `media_download.go:94-107` (calls `wa.DownloadMediaDirectToFile`, app/wa scope) | `--read-only` media download without a session | `media download` |
| Hostname, `/etc/os-release` | `main.go:21-76` | device label shown in WhatsApp Linked Devices | `auth` (pairing) |
| Pure Go image codecs (jpeg/png/gif decode, jpeg encode) | `groups_photo.go`, `profile.go`, `send_file.go`, `send_linkpreview_hq.go` | crop/resize avatars to <=640 px, thumbnails, HQ preview up to 1200 px | photo/picture commands, `send file`, `send text` |

## 4. Config, environment, limits, account-protection rules

Environment variables (complete list for scope, plus none found in other `internal` packages):
- `WACLI_STORE_DIR` store dir (`config.go:21,52`). `WACLI_CONFIG` config path (`config.go:24,74`). `XDG_STATE_HOME` (`config.go:62`).
- `WACLI_READONLY` = 1/true/yes/on (`root.go:199`).
- `WACLI_DEVICE_LABEL`, `WACLI_DEVICE_PLATFORM` (default `DESKTOP`, unknown value falls back to `CHROME`) set the companion device name/platform before pairing (`main.go:21-50`).
- `WACLI_SYNC_MAX_MESSAGES`, `WACLI_SYNC_MAX_DB_SIZE` (`storage_limits.go:11-12`).
- `WACLI_MEDIA_ROOTS` path-list of absolute dirs confining uploads; checked before delegation and again at upload in the daemon (`media_roots.go:10-56`).
- `WACLI_LINKPREVIEW_ALLOW_CIDRS` exempt CIDRs from the SSRF guard (`linkpreview.go:186-204`). `WACLI_LINKPREVIEW_SMALL` inline-only thumbnails, 300 KiB cap (`linkpreview.go:424-433`).

Storage limits (`storage_limits.go`):
- `--max-messages` beats env only when set; env applies when the flag is unset and <=0 (`:21-32`). Must be a non-negative integer.
- `--max-db-size` else env, parsed by `parseByteSize` (`:45-78`): suffixes KiB/KB/K=1024, MiB/MB/M, GiB/GB/G, B; decimals allowed; empty or `0` = unlimited. Note KB/MB/GB are binary multiples.
- Passed to `Sync` with `WarnNoLimits: true` (`sync.go:120-122`); `auth` also applies the env limits (`auth.go:91`). Enforcement is app scope (help text: "before sync stops").

Send protection and retry (all in cmd scope):
- **Rapid-send warning** (`send_helpers.go:144-162`): every send-type op reads `<store>/.last-send-at` (RFC3339Nano); if the previous send was <5s ago (`rapidSendWarningThreshold`, `:22`) it prints a stderr warning, then rewrites the file. Warn-only, never blocks. 24 call sites (send cmds, delete/revoke/edit/forward, poll vote, presence, delegated executors).
- **Send spacing** (`send_spacing.go`): `--send-spacing` on `sync`, `""` disabled (default), `2s` fixed, `500ms-5s` uniform random per op, inclusive (`:25-49,108-120`). Applies only to delegated ops in the send slot. The gap is measured from the **completion** of the previous delegated op (`record()` after execute, `send_ipc.go:384-389`); first op never waits; if the wait would pass the caller's deadline the op is refused unsent (`send_spacing.go:86-95`, `send_ipc.go:370-375`). Direct (non-delegated) sends are never paced.
- **Attempt timeout**: 45s per attempt (`send_helpers.go:19`); file sends add 1s per 64 KiB of file size (`:20,42-48`).
- **Retry rule** (`send_helpers.go:52-72,104-120`): at most one retry, after `Disconnect` + `Connect` (`:122-130`), and only if the error is `whatsmeow.ErrIQTimedOut` or contains `failed to send usync query`, `failed to get user info`, `failed to get device list`, `info query timed out` (pre-transmission lookups). A generic disconnect is deliberately **not** retried because the frame may already be submitted and a retry could create a second message ID (`:113-115`). Presence additionally retries on `not connected` because it is idempotent (`presence.go:272-281`).
- **Uncertain outcome messages**: client read timeout (`send_ipc.go:183-185`), server post-dispatch context error (`send_ipc.go:393-397`), media "check the exact local file before retrying" (`send_ipc.go:172-182,315-316`). Queued-but-expired requests get an explicit "it was not sent" (`send_ipc.go:327,347-350`).
- **Store-after-send**: local persistence happens only after WhatsApp accepted; a persistence failure becomes `store_warning`, never a retry (`send_text_history.go:10-24`, `send_ipc.go:671-673`).
- **Recipient warmup** before sends (`send_helpers.go:164-202`): for phone JIDs, `IsOnWhatsApp` canonicalizes the target, then `GetUserInfo`; failures only warn. Comment states that without it the tctoken IQ can 400 and the message is silently dropped while reporting `sent:true`.
- **Self-send guard**: `send text` refuses the linked account's own PN or LID unless `--allow-self` (`send.go:291,337-359`).
- **Edit window**: `whatsmeow.EditWindow` (`messages_edit.go:149-150`).
- **Size limits**: send file default 100 MiB, max 2048 MiB, read fully into memory (`send_file.go:34-38,500-510`); media download default 100 MiB (`internal/wa/media.go:28`), max 2048.
- **Read receipts**: `chats mark-read --receipts` sends receipts for up to 100 unread messages (flag help, `chats_state.go:118`).

## 5. Things a README-only port would get wrong

1. `wacli sync` with no flags is follow mode, not once (`sync.go:144`).
2. Delegation exists only while a `sync --follow` is past connect. `sync --once` holds the lock without a socket, so a concurrent `send` fails on the lock (`sync.go:97`, `send_ipc.go:201-203`).
3. Only 30 live commands delegate (rows marked D, plus `sync health`, which only delegates). Every other live command (`messages delete/revoke/forward`, all `groups` mutations except `create` and invite link, `channels *`, `profile *` except `picture-info`, `media backfill/retry`, `history backfill`, `auth logout`) fails with "store is locked" while sync runs unless `--lock-wait` is set and sync stops.
4. Delegated file sends pass a filesystem path, not bytes; the daemon opens it (`send_ipc.go:55,733`). Same-host shared filesystem is assumed.
5. Read commands open the DB without the lock and run while sync writes. A port that serializes reads behind the writer changes behavior.
6. `--read-only` blocks some pure reads that need a live connection or write local state: `profile picture-info/get-about/business`, `channels list`, `groups invite link get`, `contacts check` (`profile.go:194,230,266`, `channels.go:33`, `groups_invite_join.go:68`).
7. JSON errors go to stderr, success to stdout; with `--events` the error envelope is replaced by an NDJSON `error` event (`root.go:103-111`).
8. Exit code 3 for `messages wait` timeout is part of the contract (`messages_wait.go:20-22`).
9. Send spacing is off by default and applies only inside the daemon; the 5s rapid-send check only warns. Neither throttles a direct one-shot send.
10. Retry is single and narrow; a port that retries on disconnect will double-send.
11. Recipient `--to` accepts names: fuzzy-matched against local contacts, groups and chats (`internal/resolve/resolve.go:69`, `recipient.go:38-72`). Phone-shaped input with no exact match is sent to that number; ambiguity is an error in JSON or non-TTY mode and an interactive prompt otherwise. Delegated requests always resolve with `asJSON: true` (no prompt) inside the daemon.
12. App-state writes (archive, pin, mute, contacts save) skip the send queue and pacing, but mark-read joins it (`send_ipc.go:323-333`, docs/sync.md:31).
13. `history fill` only works with `--dry-run` (`history.go:85-86`).
14. `media download --read-only` downloads and decrypts straight from the CDN with no WhatsApp session, a path a Worker can reuse directly (`media_download.go:94-107`).
15. `auth` sets history limits globally before the handshake; they cannot be changed after pairing (`auth.go:95-96`).
16. A revoked session leaves a `SESSION_REVOKED` file; `auth` refuses until `auth logout` clears it (`auth.go:106-108,370-381`).
17. The device label and platform shown on the phone come from env and hostname at process start (`main.go:21-38`); default platform string `DESKTOP`.
18. The JSON success envelope always wraps the payload in `data`; `--events` NDJSON uses `ts` in Unix milliseconds.
19. **Inferred:** with default paths, the accounts config lock and the default store lock are the same `LOCK` file (`accounts.go:280`, `config.go:77`).
20. Link-preview SSRF protection checks the resolved IP in a custom dialer (`linkpreview.go:99-160`); a Worker `fetch` cannot see the resolved IP, so this guard needs a different design.
21. `sync health` proves only that the transport answers (connection generation), not archive completeness (`sync_health.go:70`).
