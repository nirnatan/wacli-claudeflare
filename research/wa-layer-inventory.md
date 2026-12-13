> This file describes wacli, which this project no longer ports. It stays as background.

# wacli WhatsApp layer inventory (internal/wa, internal/app)

Goal: list, from source, every WhatsApp protocol feature wacli's `internal/wa` and `internal/app` use, and how the sync engine behaves, so each piece can be mapped to Baileys on Cloudflare Workers or marked unportable.

Source: github.com/openclaw/wacli at 78c5713a5283f366122e1a1aa810e72eb99b05b2. All paths below are relative to `internal/`. Line numbers are from that commit. Nothing was executed.

Conventions: plain statements were read in the source and carry a `file:line`. Statements marked **[inferred]** are my reasoning, not something the code says. Section 7 is all inference.

Out of scope but followed once: the outbound message *builders* (image, video, audio, document, sticker, location, contact, poll-select, status, forward, link preview) live in `cmd/wacli/send_*.go`. `internal/wa` only exposes the generic `SendProtoMessage` and `Upload` entry points that they call. See section 6.

---

## 1. whatsmeow surface

Every whatsmeow call goes through the `wa.Client` wrapper, which holds one `*whatsmeow.Client` behind a mutex (`wa/client.go:34-44`). Almost every method refuses with `not connected` when `!cli.IsConnected()`. `app.WAClient` (`app/app.go:26-118`) is the interface that the rest of the app sees.

### 1.1 Client construction and configuration

| Symbol | Where | What wacli does |
|---|---|---|
| `sqlstore.New(ctx, "sqlite3", uri, log)` | wa/session.go:26 | Opens the session DB. See section 2. |
| `container.GetFirstDevice` / `container.NewDevice` | wa/session.go:39-46 | Single-device store. Creates a new device if none exists. |
| `whatsmeow.NewClient(deviceStore, logger)` | wa/session.go:54 | One client per process. |
| `Client.EmitAppStateEventsOnFullSync = true` | wa/session.go:57 | Required: full app-state replays must emit every mutation so wacli can rebuild its DB. `FetchAppStateEvents` refuses without it (wa/client.go:528). |
| `Client.UseRetryMessageStore = true` | wa/session.go:63 | Persists recently sent plaintext so retry receipts can be answered after a restart. |
| `Client.AutomaticMessageRerequestFromPhone = true` | wa/session.go:89 | whatsmeow asks the primary phone to resend messages that failed to decrypt. |
| `Client.EnableAutoReconnect` (get/set) | wa/client.go:127-139 | Turned off in follow mode when `--stale-threshold` is set (app/sync.go:125-135), so wacli owns reconnects. |
| `Client.ManualHistorySyncDownload` | wa/client.go:433-439 | Set true for the whole sync (app/sync.go:136-137). wacli downloads history blobs itself. |
| `wastore.DeviceProps.RequireFullSync`, `.HistorySyncConfig.{FullSyncDaysLimit, RecentSyncDaysLimit, InitialSyncMaxMessagesPerChat, FullSyncSizeMbLimit}` (`waCompanionReg.DeviceProps_HistorySyncConfig`) | wa/client.go:167-186 | Sets the history window that the primary pushes at pairing. It only has effect before pairing (comment at wa/client.go:163-166). Called from cmd/wacli/auth.go:96. |
| `Client.AddEventHandler` / `RemoveEventHandler` | wa/client.go:370-388 | Several handlers stack up: the session observer (app/app.go:223), the sync handler, backfill, presence, app-state capture, and the internal health/pair handler (wa/session.go:69). |
| `Client.DangerousInternals().DispatchEvent` | wa/session.go:66 | Injects a custom `wa.AppStateKeyUnavailable` event into the handler chain. |
| `Client.Store.ID`, `.GetLID()`, `.GetJID()`, `.PushName`, `.LIDMigrationTimestamp` | wa/client.go:96,114; wa/contacts.go:19; wa/client.go:557; wa/mediaretry.go:39 | Auth check, own identity (PN and LID), pushname gate for initial presence, and LID addressing decisions. |

### 1.2 Pairing and auth

| Symbol | Where | What wacli does |
|---|---|---|
| `Client.GetQRChannel` | wa/client.go:241 | Requested before connect whenever the device is unauthenticated. |
| `Client.ConnectContext` | wa/client.go:267 | Dial. For sync it uses a detached context with a 30 s dial timeout (wa/client.go:258-266). |
| `Client.PairPhone(ctx, phone, true, whatsmeow.PairClientChrome, "Chrome (Linux)")` | wa/client.go:297 | Phone-number pairing code. Requested on the first `QRChannelEventCode` (wa/client.go:314-326). |
| `QRChannelEventCode`, `QRChannelSuccess`, `QRChannelTimeout`, `QRChannelClientOutdated`, `QRChannelScannedWithoutMultidevice`, `QRChannelErrUnexpectedEvent`, `QRChannelEventPasskeyRequest`, `QRChannelEventPasskeyResponse`, `QRChannelEventError` | wa/client.go:301-368 | QR codes print with `qrterminal` or go to a callback. Passkey requests are refused as unsupported (wa/client.go:356-359). |
| `events.PairSuccess` | wa/session.go:74-85 | Re-wraps the replaced key store and contact store after pairing. |
| `events.PairError` | app/sync_events.go:309 | Only listed as a non-activity event for the heartbeat. |
| Pair-code failure detection | wa/session.go:53 (`logger.onError = c.observePairCodeFailure`) | Pairing failure is detected by scraping whatsmeow's error log, not from an event. |
| `Client.Logout` | wa/client.go:588-596 | Called by `auth logout` (cmd/wacli/auth.go:388). |
| `Store.Delete` | wa/session_delete.go:16 | Deletes the local device after confirmed remote revocation. |

### 1.3 Connection lifecycle events

| Event | Where handled | What wacli does |
|---|---|---|
| `events.Connected` | app/sync_events.go:224-236; app/session_state.go:109; wa/session.go:71 | Clears the group-info cache, sends `available` presence (unless quiet), renews presence subscriptions, confirms login, clears the `SESSION_REVOKED` marker, and bumps the health generation. |
| `events.Disconnected` | app/sync_events.go:245-250; app/session_state.go:131 | Signals the reconnect loop. |
| `events.StreamReplaced` | app/sync_events.go:251-259; app/session_state.go:123 | Force-`Disconnect()`, then reconnects. During login this is a terminal error. |
| `events.LoggedOut` (`Reason`, `OnConnect`) | app/sync_events.go:264-278; app/session_state.go:111 | Terminal: stops sync and writes the `SESSION_REVOKED` marker. |
| `events.ConnectFailure` (`Reason.IsLoggedOut()`) | app/session_state.go:113-118 | Login rejected. Marked as revoked when the reason is a logout. |
| `events.ClientOutdated`, `events.TemporaryBan`, `events.CATRefreshError`, `events.StreamError`, `events.ManualLoginReconnect` | app/session_state.go:119-130 | Each becomes a login error for `Connect`/`waitForLogin`. |
| `events.KeepAliveTimeout` (`LastSuccess`, `ErrorCount`) | app/sync_events.go:237, 284-303 | Drives the stale-reconnect logic (section 3). |
| `whatsmeow.KeepAliveMaxFailTime`, `KeepAliveIntervalMax`, `KeepAliveResponseDeadline` | app/sync.go:25-27 | Upper bound for `--stale-threshold`. |
| `events.OfflineSyncPreview` / `events.OfflineSyncCompleted` | app/sync_events.go:205-223 | Progress output. Completion records "successful sync" freshness. |
| `Client.IsConnected`, `Client.IsLoggedIn` | wa/client.go:124; wa/health.go:47 | State checks. |
| `DangerousInternals().SendIQ(DangerousInfoQuery{Namespace:"w:p", Type:"get", To: ServerJID})`, `GetSocketWaitChan()` | wa/health.go:48-51 | Transport health probe: one ping IQ, a 5 s timeout, and socket identity compared before and after. |

### 1.4 Messages in (live)

| Symbol | Where | What wacli does |
|---|---|---|
| `events.Message` (`Info.{Chat,Sender,ID,Timestamp,IsFromMe,PushName,DeviceSentMeta,AddressingMode}`, `Message`, `RawMessage`, `UnwrapRaw()`) | app/sync_events.go:99-108, 629-695; wa/messages.go:109-129 | Parsed into `wa.ParsedMessage` (wa/messages.go:76-107). It is then stored, counted, sent to the webhook, used to queue media, and used for poll side effects. |
| `waE2E.Message` fields parsed | wa/messages.go:229-302 | `DeviceSentMessage`, `EditedMessage`, `ProtocolMessage` (`MESSAGE_EDIT`, `REVOKE`, `HistorySyncNotification`), `AssociatedChildMessage`, `GroupStatusMentionMessage`, `CommentMessage`, reactions, text, media, location, contact(s), business/interactive/template/buttons (wa/messages_business.go), polls V1/V2/V3, poll updates, poll add-option, `CallLogMessage`, albums, `ContextInfo` (mentions, quoted message, forwarding score, `MemberLabel`), and `AIRichResponseMessage` (wa/messages.go:500). |
| `Client.DecryptSecretEncryptedMessage` | wa/client.go:390-398; used at app/sync_edits.go:119, app/sync_polls.go:162 | Decrypts encrypted edits (`SecretEncryptedMessage`) and encrypted poll messages. |
| `Client.DecryptReaction` | wa/client.go:413-421; app/sync_events.go:966-985 | Decrypts `EncReactionMessage`. |
| `Client.DecryptPollVote` | wa/polls.go:141-149; app/sync_polls.go:288 | Decrypts poll votes. |
| `whatsmeow.HashPollOptions` | app/sync_polls.go:422 | Matches decrypted vote hashes back to the stored option names. |
| `Client.ParseWebMessage(chat, *waWeb.WebMessageInfo)` | wa/client.go:423-431; app/sync_events.go:802,823; app/sync_polls.go:50,67,118 | Turns history `WebMessageInfo` into an `events.Message`, so the same decrypt paths work for history. |
| `events.UndecryptableMessage` (`IsUnavailable`, `UnavailableType`, `DecryptFailMode`) | app/sync_events.go:174-204, 989-1010 | Records a diagnostic row and a warning. Recovery is left to whatsmeow's automatic re-request. |
| `events.UnavailableTypeUnknown`, `events.DecryptFailShow` | app/sync_events.go:991,1006 | Wording of the warning. |

### 1.5 Receipts and presence

| Symbol | Where | What wacli does |
|---|---|---|
| `events.Receipt` (`Type`, `IsFromMe`, `Chat`, `Sender`, `MessageIDs`, `Timestamp`) | app/sync_events.go:135-149, 460-502; app/message_receipts.go:54-80 | (a) A `read-self` receipt, or a `read` receipt from our own account, clears local unread. (b) Delivery, read and played receipts for our own messages are stored per recipient. (c) Delivered, read and played receipts are optionally sent to the webhook. |
| `Client.TryFetchPrivacySettings(ctx, false)` | wa/receipts.go:33 | Picks `read` or `read-self` from the read-receipt privacy setting. |
| `Client.MarkRead(ids, ts, chat, sender, receiptType)` | wa/receipts.go:38 | Batches of at most 100 IDs (app/read_receipts.go:13), one batch per sender in groups. |
| `Client.SendPresence(Available/Unavailable)` | wa/client.go:555-574; app/sync_events.go:1012-1034 | Available after connect and on `PushNameSetting`. Unavailable on every exit. Each send is bounded to 5 s. |
| `Client.SendChatPresence(jid, state, media)` | wa/client.go:545-553 | Typing and paused indicators. |
| `Client.SubscribePresence` | wa/client.go:578-586; app/presence.go:111,155 | Subscriptions are re-sent after every reconnect. At most 256 are tracked (app/presence.go:21), each with a 5 s timeout (app/presence.go:25). |
| `events.Presence`, `events.ChatPresence`, `events.PushNameSetting` | app/sync_events.go:150-168, 239-244; app/presence.go:100 | Emitted as NDJSON events. Typing (`ChatPresence` composing/paused) is optionally sent to the webhook. |

### 1.6 History sync and on-demand backfill

| Symbol | Where | What wacli does |
|---|---|---|
| `ProtocolMessage.HistorySyncNotification` (`waE2E.HistorySyncNotification`, `SyncType`, `DirectPath`, `FileEncSHA256`, `EncHandle`) | app/sync_events.go:101-107, 717-722 | The sync handler skips `ON_DEMAND` notifications and downloads every other kind. |
| `Client.DownloadHistorySync(ctx, notif, true)` | wa/client.go:441-449 | Downloads, decrypts and inflates the whole blob into `*waHistorySync.HistorySync` in memory. |
| `Client.DeleteMedia(MediaHistory, directPath, encSHA, encHandle)` | wa/client.go:400-411; app/sync_events.go:708 | Deletes the history blob from the server after processing. |
| `events.HistorySync` (`Data.Conversations[].{ID, Messages[].Message, UnreadCount, MarkedAsUnread, EndOfHistoryTransferType}`, `Data.CallLogRecords`, `Data.SyncType`) | app/sync_events.go:128-134, 770-886; app/backfill.go:84-108 | See section 3.4. |
| `Client.BuildHistorySyncRequest(&lastKnown, count)` + `SendMessage(ownJID, msg, SendRequestExtra{Peer:true})` | wa/client.go:451-479 | On-demand backfill request sent to the primary as a peer message. |
| `waHistorySync.HistorySync_ON_DEMAND`, `Conversation_COMPLETE_AND_NO_MORE_MESSAGE_REMAIN_ON_PRIMARY` | app/backfill.go:85,126,284 | Matches responses and detects the end of a chat's history. |

### 1.7 App state (archive, pin, mute, read, star, labels, contacts, call log)

| Symbol | Where | What wacli does |
|---|---|---|
| `Client.FetchAppState(name, fullSync, onlyIfNotSynced)` | wa/client.go:500-512; app/sync_recovery.go:166-180 | On every connect it fetches `regular_high`, `regular_low` and `regular`. `regular` is fetched as a full sync. |
| `Client.DangerousInternals().FetchAppState(...)` (returns `[]any` events and does **not** dispatch them globally) | wa/client.go:517-532; app/chat_state.go:664 | Recovery and replay path. wacli persists exactly the returned events in order. |
| `whatsmeow.BuildAppStateRecoveryRequest(name)` + `Client.SendPeerMessage` | wa/client.go:481-498; app/chat_state.go:421,541 | Asks the primary phone for an app-state snapshot. |
| `Client.SendAppState(PatchInfo)` | wa/appstate.go:13-21 | Every outbound app-state write. |
| `appstate.BuildArchive`, `BuildPin`, `BuildMute`, `BuildMarkChatAsRead` | wa/appstate.go:54-68 | Chat-state commands. Each takes a `beforeApply` hook that reserves wacli persistence before sending. |
| `appstate.BuildSettingPushName` | wa/profile.go:91 | Set the profile name. |
| Hand-built `PatchInfo` with `IndexDeleteMessageForMe` (`WAPatchRegularHigh`) | wa/send.go:98-120 | Delete-for-me. |
| Hand-built `PatchInfo` with `IndexContact` (`WAPatchCriticalUnblockLow`, `waSyncAction.ContactAction` with `PnJID`/`LidJID`) | wa/contact_save.go:16-55 | Save a contact to the address book. |
| `appstate.WAPatchName`, `AllPatchNames`, `WAPatchRegular`, `RegularHigh`, `RegularLow`, `CriticalUnblockLow` | app/sync_events.go:440-458 | Maps each event type to its collection for recovery markers. |
| `appstate.ErrMismatchingLTHash`, `appstate.ErrKeyNotFound` | app/sync_recovery.go:27; app/chat_state.go:242-244 | Triggers recovery. |
| `events.AppStateSyncError`, `events.AppStateSyncComplete` (`Recovery`, `Name`) | app/sync_events.go:260; app/chat_state.go:502 | Starts recovery; completes a recovery capture. |
| `events.Archive`, `UnarchiveChatsSetting`, `Pin`, `Mute`, `MarkChatAsRead`, `Star`, `DeleteForMe`, `Contact`, `LabelEdit`, `LabelAssociationChat`, `LabelAssociationMessage`, `AppState` (call-log actions) | app/sync_events.go:113-127, 415-438 | Persisted in order through `appStatePersistenceSequencer` (app/app_state.go). |
| `Store.AppState.GetAppStateVersion` | wa/appstate.go:33 | `HasLocalAppState`: is the version greater than 0. |
| Wrapped `store.AppStateSyncKeyStore` (`appStateKeyGuard`) | wa/app_state_keys.go:33-114 | Detects key shares that arrive with empty key data. It records them in wacli.db and returns `ErrEmptyAppStateKeyShare`, which starts a collection-scoped recovery. |
| Wrapped `store.ContactStore` and `store.AppStateStore` (`ContactStoreJournal`) | wa/contact_journal.go:20-178; wa/session.go:97-110 | Journals every `PutContactName`/`PutAllContactNames` and every version write, in SDK order, so wacli can mirror contact names. |

### 1.8 Calls

| Symbol | Where | What wacli does |
|---|---|---|
| `events.CallOffer`, `CallAccept`, `CallPreAccept`, `CallTransport`, `CallOfferNotice`, `CallRelayLatency`, `CallTerminate`, `CallReject` (`types.BasicCallMeta`, raw `waBinary.Node`) | wa/calls.go:62-85; app/sync_events.go:109-112 | Parsed into call-event rows. The media type is read from the raw call node (wa/calls.go:288). wacli does not answer or place calls. |
| `waProto.CallLogMessage` | wa/calls.go:41 | Call-log messages in chats. |
| `waSyncAction.CallLogRecord` (history `CallLogRecords`, app-state `CallLogAction`, `DeleteIndividualCallLog`) | wa/calls.go:87-170; app/sync_events.go:861-886 | Imports and deletes call history. |

### 1.9 Groups and communities

| Symbol | Where |
|---|---|
| `Client.GetGroupInfo` | wa/client.go:541. Cached for 10 min, failures for 1 min (app/group_info.go:21,25). Cleared on `events.GroupInfo`, `JoinedGroup` and `Connected`. |
| `Client.GetJoinedGroups` | wa/groups.go:56 (used by `--refresh-groups`, app/bootstrap.go:37) |
| `Client.CreateGroup(whatsmeow.ReqCreateGroup)` | wa/groups.go:28 |
| `SetGroupName`, `SetGroupTopic`, `SetGroupAnnounce`, `SetGroupLocked`, `SetGroupPhoto`, `SetGroupJoinApprovalMode`, `SetGroupMemberAddMode` | wa/groups.go:66,76,86,96,109,120,135 |
| `LinkGroup`, `UnlinkGroup`, `GetSubGroups` (communities) | wa/groups.go:146,157,168 |
| `UpdateGroupParticipants` (`ParticipantChangeAdd/Remove/Promote/Demote`) | wa/groups.go:188-202 |
| `GetGroupRequestParticipants`, `UpdateGroupRequestParticipants` (`ParticipantChangeApprove/Reject`) | wa/groups.go:219,230-240 |
| `GetGroupInviteLink`, `JoinGroupWithLink`, `LeaveGroup` | wa/groups.go:250,260,270 |
| `events.GroupInfo`, `events.JoinedGroup` | app/sync_events.go:169-173 (cache invalidation only) |

### 1.10 Newsletters (channels)

`GetNewsletterInfoWithInvite` (wa/newsletters.go:19), `FollowNewsletter` (:29), `UnfollowNewsletter` (:39), `GetSubscribedNewsletters` (:49, used by `--refresh-channels` at app/bootstrap.go:88), `GetNewsletterInfo` (:59), and `UploadNewsletter` (:69, unencrypted upload whose returned `Handle` is passed as `SendRequestExtra.MediaHandle`, wa/send.go:50).

### 1.11 Contacts, identity and LID

| Symbol | Where | What wacli does |
|---|---|---|
| `Client.GetUserInfo` | wa/contacts.go:31; wa/contacts.go:33-37 | Also used as a fallback to resolve PN to LID. |
| `Client.IsOnWhatsApp` | wa/contacts.go:57 | Number lookup. |
| `Store.Contacts.GetContact` / `GetAllContacts` | wa/contacts.go:67,77 | Name resolution while storing messages (app/sync.go:481,504) and `--refresh-contacts` (app/bootstrap.go:15). |
| `Store.LIDs.GetLIDForPN` / `GetPNForLID` | wa/contacts.go:27,90 | PN and LID canonicalisation everywhere (`canonicalStoreJID`). |
| Direct SQL on whatsmeow tables `whatsmeow_lid_map`, `whatsmeow_device`, `whatsmeow_contacts` | app/session_resolver.go:75,89,96,119,146-152 | Read-only resolver that never opens a whatsmeow client. |
| LID rewrite before `SendMediaRetryReceipt`, `MarkRead` and `BuildPollVote` | wa/mediaretry.go:38-51; wa/receipts.go:28; wa/polls.go:120 | Pre-translates PN to LID when `LIDMigrationTimestamp > 0`, so the keys embedded in a message match what `SendMessage` puts on the wire. |
| Historical LID to PN migration | app/lid_migration.go:12-61 | Runs on every sync connect (app/sync.go:202) and on `EnsureAuthed`. |

### 1.12 Profile

`SetProfilePicture` uses a raw `DangerousInternals().SendIQ` of the `w:profile:picture` IQ, because whatsmeow's helper always sets `target` (wa/profile.go:14-55). `GetProfilePictureInfo` (wa/profile.go:68). `SetStatusMessage` (:81). `SetProfileName` uses an app-state patch and then sets `Store.PushName` (:84-98). `GetBusinessProfile` (:107).

### 1.13 Send primitives

`Client.SendMessage` (wa/send_intent.go:19), `GenerateMessageID` (wa/send_intent.go:16), `SendRequestExtra{ID, Peer, MediaHandle}`, `BuildReaction` (wa/send.go:64), `BuildRevoke` (wa/send.go:78), `BuildEdit` (wa/send.go:129), `BuildPollVote` (wa/polls.go:107), and `Upload(data []byte, mediaType)` (wa/send.go:148-156). See section 6.

### 1.14 Media

`Client.DownloadMediaWithPathToFile` (wa/media.go:140), `Client.SendMediaRetryReceipt` (wa/mediaretry.go:35), `whatsmeow.DecryptMediaRetryNotification` + `ErrMediaNotAvailableOnPhone` (wa/mediaretry.go:57-63), `events.MediaRetry`, `events.MediaRetryError`, `MediaImage/Video/Audio/Document/History/LinkThumbnail`, `socket.Origin`, `hkdfutil.SHA256`, and the error sentinels `ErrTooShortFile`, `ErrInvalidMediaEncSHA256`, `ErrInvalidMediaHMAC`, `ErrInvalidMediaSHA256`, `ErrFileLengthMismatch`, `DownloadHTTPError`, `ErrMediaDownloadFailedWith403/404/410` (wa/media.go:232-333; app/media_retry.go:444-448). See section 4.

### 1.15 libsignal

`go.mau.fi/libsignal/logger` (`signalLog.Setup`) is replaced by a logger that drops Debug and Info, because they can contain keys. Warning and Error messages are reduced to an allow-listed operation label and emitted as `libsignal_diagnostic` warnings (wa/logger.go:20-70). wacli makes no other direct libsignal calls. All Signal crypto goes through whatsmeow.

---

## 2. Session and device storage

- **Layout.** The store directory holds `session.db` (whatsmeow) and `wacli.db` (wacli's own index) side by side (app/app.go:178, 211). The `wa.Client` opens only `session.db`. `KeyStateStore` is `wacli.db`, used for app-state key recovery metadata (app/app.go:212).
- **Open** (wa/session.go:17-92): `New` rejects paths containing `?` or `#`, to stop SQLite URI parameter injection (wa/client.go:58-61). It chmods `session.db`, `-wal` and `-shm` to 0600 before and after opening (wa/session.go:23,35; sqliteutil/files.go:12-20). It then calls `sqlstore.New(ctx, "sqlite3", "file:<path>?_foreign_keys=on", ...)` with the `mattn/go-sqlite3` cgo driver (wa/session.go:9,26). The only pragma wacli sets is `_foreign_keys=on`. Journal mode and the rest are whatsmeow's sqlstore defaults; I did not read whatsmeow to confirm what those are **[inferred]**. Next it takes `GetFirstDevice`, or `NewDevice` when there is none (single account), wraps the contact store, app-state store and app-state key store (wa/session.go:51, 68, 97-110), and creates the client.
- **Read-only resolver** (`app/session_resolver.go`): this is for commands opened `--read-only`. It opens `session.db` with `_foreign_keys=on&_busy_timeout=5000&mode=ro&_query_only=1&readonly_shm=1`, adding `&immutable=1` when no `-journal`/`-wal`/`-shm` sidecar exists (app/session_resolver.go:43-58). It resolves LID and PN through raw SQL against `whatsmeow_lid_map` and `whatsmeow_device`, and chat names through `whatsmeow_contacts` (app/session_resolver.go:67-170). This couples wacli to whatsmeow's table schema.
- **`session_delete.go`**: `DeleteLocalSession` opens a fresh client on the path and calls `Store.Delete(ctx)` when a device ID exists (wa/session_delete.go:7-17). The caller must hold the store lock. It runs only from `auth logout` after `SessionRevoked` (cmd/wacli/auth.go:370-378). Otherwise `auth logout` calls the server-side `Logout` (cmd/wacli/auth.go:388).
- **`session_state.go`**: one `sessionObservation` per client lifetime, registered in `OpenWA` (app/app.go:219-226).
  - `Connected` leads to `confirmLogin`, which removes `<storeDir>/SESSION_REVOKED` (app/session_state.go:94-105).
  - `LoggedOut`, or `ConnectFailure` whose `Reason.IsLoggedOut()` is true, marks the session revoked. It then writes `SESSION_REVOKED` atomically with `reason=` and `recorded_at=` (app/session_state.go:22-31, 142-155). Revocation is terminal for that client: `prepareConnect` returns the stored error from then on (app/session_state.go:80-92).
  - `ClientOutdated`, `TemporaryBan`, `StreamReplaced`, `CATRefreshError`, `StreamError` and `ManualLoginReconnect` are login errors, not revocations (app/session_state.go:119-130).
  - `App.Connect` waits for `confirmed` or a terminal error (app/app.go:326-351; app/session_state.go:157-177).
  - Why a marker file exists: whatsmeow deletes the device row asynchronously, so a shutdown that races it could still report the session as authed (app/session_state.go:18-21).
- **Detection and recovery of a revoked session.** In sync, `LoggedOut` emits `logged_out` with the reason code and the hint "run `wacli auth logout` then `wacli auth --phone`". It also signals the loop to stop instead of reconnecting (app/sync_events.go:24-28, 264-278). Every reconnect path checks `loggedOutPending` first, because `Disconnected` and `LoggedOut` arrive back to back (app/sync_idle.go:12-24, 147-172). The `auth` and `doctor` commands read the marker (cmd/wacli/auth.go:142, doctor.go:227).
- **`IsAuthed`** checks `Store.ID != nil` (wa/client.go:93-97).

---

## 3. Sync engine

### 3.1 Modes and options

`SyncModeBootstrap`, `SyncModeOnce` and `SyncModeFollow` (app/sync.go:29-35). Bootstrap and once exit when idle. `IdleExit` defaults to 30 s (app/sync.go:101-103). Options include `MaxReconnect`, `StaleThreshold`, `MaxMessages`, `MaxDBSizeBytes`, `DownloadMedia`, `Refresh{Contacts,Groups,Channels}`, presence mode `normal|quiet`, and the webhook URL, secret, allow-private flag and event set (app/sync.go:59-82).

### 3.2 Startup order (`App.Sync`, app/sync.go:88-267)

1. Validate that `StaleThreshold < KeepAliveMaxFailTime - KeepAliveIntervalMax - KeepAliveResponseDeadline` (app/sync.go:104-106). Warn when storage is uncapped. Check storage limits before starting (app/sync.go:114).
2. `OpenWA`. In follow mode with a stale threshold, disable whatsmeow auto-reconnect; this fails if a connection is already open (app/sync.go:125-135). Turn manual history download on.
3. If media download is on: a media queue of 512 with 4 workers (app/sync.go:152-167). If a webhook is set: a webhook queue of 512 with 1 worker (app/sync.go:172-177).
4. Register the sync event handler (app/sync.go:180), then connect (`connectForSync`, app/sync.go:269-306). An already-authed sync uses `DetachSocket` with a 30 s dial bound (wa/client.go:258-266). Auth connects get 3 attempts, retried only on errors that look like websocket, EOF or timeout, with delay `attempt*500ms` (app/sync.go:20, 282-333).
5. A deferred cleanup always sends `unavailable` presence on exit and stops presence renewals (app/sync.go:191-199).
6. Migrate historical LIDs (app/sync.go:202), then `syncAppStateDeltas` (section 3.6), then the optional contacts, groups and channels refresh (app/bootstrap.go), then the `AfterConnect` hook (used by backfill).
7. Enter `runSyncFollow` or `runSyncUntilIdle`. For one-shot modes, wait for the media queue to drain on success (app/sync.go:251-254). Record the successful-sync timestamp only when no app-state persistence is pending or failed and the client is still connected and authed (app/sync.go:261-265; app/sync_limits.go:22-25).

### 3.3 Reconnect, backoff, idle, stale

- **Backoff**: `ReconnectWithBackoff(min=2s, max=30s)` doubles the delay after each failed `Connect`, with `AllowQR=false` and `DetachSocket=true` (wa/client.go:599-620; app/sync_idle.go:131-145). `MaxReconnect` > 0 wraps the loop in a timeout. 0 means retry forever.
- **Follow loop** (app/sync_idle.go:36-85): handles `ctx.Done` (stop), `staleReconnect`, `disconnected` (reconnect) and `loggedOut` (stop). Reconnects run in a goroutine so a logout can interrupt them (app/sync_idle.go:150-172).
- **Stale detection**: on `KeepAliveTimeout` in follow mode with `StaleThreshold > 0`, if `time.Since(LastSuccess) >= threshold`, send a stale request (app/sync_events.go:284-303). The loop ignores requests whose `lastSuccess` predates the current connection epoch, then force-`Disconnect()`s and reconnects (app/sync_idle.go:42-65).
- **StreamReplaced**: force-`Disconnect()`, then treated like `Disconnected` (app/sync_events.go:251-259).
- **Idle exit** (one-shot modes): poll every 250 ms, or 1 s when `IdleExit >= 2s`, and exit when `now - lastEvent >= IdleExit` (app/sync_idle.go:87-126). `lastEvent` advances on `Message`, call events, app-state events, `HistorySync` (once per conversation and per message during processing), `Receipt` and `UndecryptableMessage`. `ChatPresence` and `Presence` deliberately do not advance it (app/sync_events.go:150-168).
- **Heartbeat**: follow mode only. On any event outside the non-activity list (app/sync_events.go:305-325), write `<storeDir>/HEARTBEAT` (RFC3339) atomically, at most once per minute (app/heartbeat.go:12-39). `doctor` reads it.
- **Health probe**: `ProbeTransport` sends one `w:p` IQ with a 5 s timeout. It fails if the socket or the connection generation changed during the probe, and only one probe runs at a time (wa/health.go:11-81). Its callers are outside my scope **[inferred: used by cmd/wacli doctor or health]**.
- **Panic isolation**: the event handler recovers panics, emits `event_handler_panic` with the stack, and marks persistence failed (app/sync_events.go:77-97).

### 3.4 History sync processing

- Notifications other than on-demand go to `DownloadHistorySync`, then `handleHistorySync`, then `DeleteHistorySyncMedia` (app/sync_events.go:697-715). The whole decoded `HistorySync` protobuf is held in memory; there is no chunked streaming (wa/client.go:448). wacli sets no chunk size. Chunk sizing is whatever the primary sends, shaped only by the pairing-time `HistorySyncConfig` (section 1.1).
- `handleHistorySync` (app/sync_events.go:770-859):
  1. Store `CallLogRecords` as call events.
  2. For each conversation: store member labels and the unread count or marked-unread flag, then go through the messages one by one with `ParseHistoryMessage`. Encrypted edits and encrypted reactions are re-parsed through `ParseWebMessage` and decrypted. Polls are normalised. Each message is stored with `skipOwnReadMark: true`, counted, and its media queued. Poll side effects are flushed once per conversation.
  3. At most 10 distinct "unhandled payload" warnings per blob; the rest are summarised (app/sync_events.go:724-768).
  4. Progress is emitted every 25 messages (app/sync_events.go:952-957).
- Storage limits: `syncStorageLimits.StoreParsedMessage` checks `CountMessages` and the on-disk size of `wacli.db` + `-wal` + `-shm` before and after each insert. On the first breach it cancels the sync context (app/sync_limits.go:27-70; app/sync.go:335-376). The session DB is not counted.

### 3.5 On-demand backfill (`BackfillHistory`, app/backfill.go)

- Limits: `DefaultBackfillCount=50`, `MaxBackfillCount=500`, `DefaultBackfillRequests=1`, `MaxBackfillRequests=100`, per-request wait 60 s, and `IdleExit` 5 s (app/backfill.go:31-36, 341-365). `RequestHistorySyncOnDemand` defaults the count to 50 (wa/client.go:458-460).
- It runs as `Sync(SyncModeOnce)` with an `AfterConnect` hook (app/backfill.go:223-294). Each round anchors on the oldest stored message (`GetOldestMessageInfo`), or on `--before <msgID>` for a single gap fill (app/backfill.go:313-339). It sends the request and waits for an `ON_DEMAND` `HistorySync` for that chat (handler at app/backfill.go:110-133).
- Identity fallback: it asks by the LID first and retries the same anchor by PN when the first gets no answer, then sticks with whichever identity worked. This is because the primary files chats under one identity only (#444) (app/backfill.go:183-221).
- Anchor fallback: on a timeout it retries once with the next newer local message (app/backfill.go:244-256).
- It stops when the oldest message did not change, no messages came back, or `EndOfHistoryTransferType == COMPLETE_AND_NO_MORE_MESSAGE_REMAIN_ON_PRIMARY` (app/backfill.go:268-290).
- Responses carry no request ID. A late reply matches by chat only (comment at app/backfill.go:187-188).

### 3.6 App-state sync and recovery

- On every sync connect (`syncAppStateDeltas`, app/sync_recovery.go:123-181):
  1. Resume any durable recovery debt recorded in wacli.db.
  2. For collections whose full sync is known to be broken: issue a rate-limited background recovery request plus an incremental fetch.
  3. Otherwise run the full-sync recovery.
  4. Fetch `regular_high` (incremental), `regular_low` (incremental) and `regular` (full).
- On `AppStateSyncError`, only `ErrMismatchingLTHash` or `ErrEmptyAppStateKeyShare` trigger recovery, at most once per collection in flight (app/sync_recovery.go:20-55). Recovery takes the chat-state lock with a 30 s timeout, records a generation in wacli.db, and runs a full `FetchAppStateEvents` (30 s). If that fails, it sends `BuildAppStateRecoveryRequest` to the phone and waits 30 s (app/sync_recovery.go:18, 57-115).
- Late answers: a background capture keeps listening for `AppStateSyncComplete{Recovery:true}` for up to 24 h. Background requests are limited to one per collection per 6 h. Chat-state commands retry with 250 ms to 5 s backoff and wait at most 5 min for recovery (app/chat_state.go:23-34).
- Ordering: every app-state event and fetch result is persisted through a ticketed sequencer, so wacli.db applies mutations in whatsmeow's order. Write-ahead recovery markers are set before persistence and cleared after it (app/sync_events.go:329-413; app/app_state.go).
- Contact names: the `critical_unblock_low` collection is mirrored from the contact-store journal, not from events (app/chat_state.go:681-688; app/contact_save.go:171).

### 3.7 Live message path specifics (app/sync_events.go:629-695)

- A content-free message whose ID already exists with real content is ignored as a protocol retry.
- Unread increments only for new, non-own, contentful, non-reaction, non-revoked messages.
- Archive "incoming unarchives" handling is reconciled after older app-state fetches finish.
- Own messages to a PN chat reconcile the local send intent against the LID alias (app/sync.go:455-461).

---

## 4. Media

- **Download (normal)**: `DownloadMediaToFile` calls whatsmeow's `DownloadMediaWithPathToFile`, which writes the ciphertext to a temp file in the target directory, verifies it and decrypts in place. Memory use is constant (wa/media.go:97-166). A `limitedDownloadFile` wrapper enforces the cap (`max + 26` bytes for padding and MAC) on `Write`, `WriteAt`, `ReadFrom` and `Truncate` (wa/media.go:441-517). The file is fsynced and then atomically renamed.
- **Cap**: `MaxMediaDownloadSize = 100 MiB` by default. The cap is checked against the announced `FileLength` before download and against the bytes while streaming (wa/media.go:26-74). Callers can raise it.
- **Download (retried media)**: `DownloadMediaDirectToFile` is wacli's own HTTP downloader (wa/media.go:180-268). It GETs `https://mmg.whatsapp.net<directPath>?hash=<b64url encSHA>&mms-type=<t>&__wa-mms=` with the `Origin`/`Referer` headers set to `socket.Origin` and a 10 s response-header timeout (wa/media.go:30-43, 270-352). Two passes: pass 1 streams the body to the temp file while computing SHA-256 over the ciphertext and HMAC-SHA256(macKey, iv || ciphertext), holding back the last 10 bytes as the MAC tag (wa/media.go:320-379). Pass 2 does AES-256-CBC decryption in place in 64 KiB chunks, computes the plaintext SHA-256, checks PKCS7 padding, and truncates (wa/media.go:381-432). Keys come from `HKDF-SHA256(mediaKey, info=<media type app info>, 112 bytes)`, split into iv [0:16], cipherKey [16:48] and macKey [48:80] (wa/media.go:434-437). It is used because re-uploaded ciphertext can differ, so only the plaintext SHA and the HMAC are verified (wa/media.go:168-178).
- **Where bytes go**: `<storeDir>/media/<sanitised chatJID>/<sanitised msgID>/[<mediaType>/]<filename>` (app/media.go:113-139). The directory is private. The local path is recorded with `MarkMediaDownloaded` (app/media.go:256).
- **Sync media queue**: buffer of 512 and 4 workers (app/sync.go:153,158), with per-job panic recovery (app/media.go:166-224). A job is skipped when the media is already downloaded or lacks a type, direct path or key (app/media.go:227-249).
- **Media backfill** (`BackfillMedia`): downloads rows that have no local file, 4 workers by default (app/media_backfill.go:47-110).
- **Media cache**: `CopyVerifiedMediaCache` reuses a cached local file only when it is a regular file, within the cap, and matches `FileLength` and `FileSHA256`. Otherwise it reports a miss so the network is used (app/media_cache.go:15-125).
- **Media retry** (`RetryMedia`): sends `SendMediaRetryReceipt` (after the LID rewrite) in batches of 32 by default. It waits up to 30 s per batch, polling every 250 ms, and decrypts `events.MediaRetry` with the message's media key (app/media_retry.go:124-345; wa/mediaretry.go:21-67). On `NotFound` it first tries the stored direct path. It marks the row unavailable only on an explicit 403, 404 or 410 (app/media_retry.go:387-449). A single-message retry is capped at 30 s (app/media_retry.go:78-92). Group retries need the sender JID and the group addressing mode (app/media_retry.go:232-256).
- **Upload**: `Upload(ctx, data []byte, mediaType)` takes the whole file as a byte slice (wa/send.go:148-156). `cmd/wacli/send_file.go:176-178` passes the full `data` buffer, so **uploads buffer the whole file in memory**. Downloads do not. Encryption happens inside whatsmeow. Newsletter uploads use `UploadNewsletter` (unencrypted) and pass `up.Handle` to the send (cmd/wacli/send_file.go:176, 230).
- **Crypto summary**: AES-256-CBC, HMAC-SHA256 truncated to 10 bytes, SHA-256 (plaintext and ciphertext) and HKDF-SHA256, all hand-written in wacli for the direct path and done by whatsmeow otherwise. Media-retry notifications are decrypted by whatsmeow (`DecryptMediaRetryNotification`; AES-GCM with a key derived from the media key **[inferred from whatsmeow knowledge, not read]**).

---

## 5. Outbound side effects

### 5.1 Webhooks (app/webhook.go, app/webhook_events.go)

- **Enabled by** `SyncOptions.WebhookURL`. Event kinds are `message` (the default), `receipt` and `chat_presence`, chosen with `--webhook-events` (app/webhook_events.go:19-74).
- **Queue**: a buffered channel of 512 and **one** worker (app/sync.go:173-175). When the queue is full the event is dropped with a `sync_webhook_dropped` warning and a running total (app/webhook.go:74-100). **There are no retries.** A failed POST is logged as `sync_webhook_failed` and the event is discarded (app/webhook.go:141-149). The code comment says a dropped message is "caught by reconciliation" (app/webhook.go:87).
- **Request**: `POST`, `Content-Type: application/json`, `User-Agent: wacli/<version>`, and a 5 s per-request timeout (app/webhook.go:35, 165, 278-292). The URL must be http or https (app/webhook.go:294-303).
- **Signing**: when a secret is set, `X-Wacli-Signature: sha256=<hex HMAC-SHA256(secret, body)>` (app/webhook.go:288-290, 325-329).
- **SSRF**: by default it uses `linkpreview.NewSafeHTTPClient()`, which is presumably private-IP filtering **[inferred, not read: outside scope]**. `--webhook-allow-private` switches to a plain client with a 10 s timeout. Both clients refuse redirects (app/webhook.go:26-68, 175-178).
- **Payload shapes**:
  - `message`: a flattened `wa.ParsedMessage` (fields at wa/messages.go:76-107: `MentionedJIDs, Chat, ID, SenderJID, Timestamp(UTC), FromMe, Text, Buttons, Location, Poll, PollVote, PollAdd, PushName, ReplyToID, ReplyToSenderJID, ReplyToDisplay, ReactionToID, ReactionEmoji, IsForwarded, ForwardingScore, StarredKnown, Starred, Edited, Revoked, Call, UnhandledPayload`; `MemberLabel` is `json:"-"`). `Media` is replaced by `{Type, Caption, Filename, MimeType, FileLength}`, which leaves out the direct path and keys on purpose. `ChatName` comes from wacli.db. There is no `EventType` field on message payloads (app/webhook.go:37-50, 208-227; app/webhook_events.go:14-16). JIDs are canonicalised: LID becomes PN where known (app/webhook.go:229-276).
  - `receipt`: `{EventType:"receipt", Chat, Sender, MessageIDs[], Timestamp, Type: delivered|read|played, IsFromMe}`. Only those three types are forwarded (app/webhook_events.go:109-167).
  - `chat_presence`: `{EventType:"chat_presence", Chat, Sender, State: composing|paused, Media}` (app/webhook_events.go:118-185).
- Messages go to the webhook only from the live path after a successful store (app/sync_events.go:683-685). History-sync messages are **not** sent.

### 5.2 Events emitted

With `--events`, everything goes as NDJSON through `out.EventWriter`: `emitEvent`, `emitOrPrint`, and `emitWarning` (the `warning` event carries `code` and `message`) (app/events.go:8-57). Otherwise output goes to stderr or a TTY status line. Event names seen in my scope:

- `connected`, `disconnected`, `stream_replaced`, `reconnecting`, `stale`, `logged_out`, `stopping`, `idle_exit`
- `history_sync`, `progress`, `offline_sync_preview`, `offline_sync_completed`
- `backfill_requesting`, `backfill_response`, `backfill_stopped`
- `app_state_full_sync_completed`, `app_state_recovery_requested`
- `chat_presence`, `presence`
- `media_recovery`, `media_worker_panic`, `event_handler_panic`

Plus about 40 warning codes, for example `undecryptable_message`, `history_download_failed`, `sync_webhook_failed` and `libsignal_diagnostic`.

### 5.3 Read receipts

`MarkChatReadWithReceipts` picks up to 100 unread inbound messages, groups them by sender in groups, and sends `read`, or `read-self` when the privacy setting is `none` or the chat is a newsletter. It returns `unknown` when it sent `read`, because whatsmeow may downgrade it silently (wa/receipts.go:18-54; app/read_receipts.go:13-124). Group addressing mode comes from `GetGroupInfo` (app/read_receipts.go:62). Separately, the app-state path is `MarkChatAsRead` (wa/appstate.go:66).

### 5.4 Presence

- `available` after connect (wa/client.go:288-293), skipped when the pushname is empty or in quiet mode. Re-sent on `Connected` and `PushNameSetting` during sync.
- `unavailable` on every sync exit (app/sync.go:191-199).
- Presence subscriptions are refused in quiet mode, because WhatsApp sends presence only to devices shown as online (app/presence.go:15-17, 95-97).

---

## 6. Send path

- **One choke point**: every chat message goes through `sendTrackedMessage` (wa/send_intent.go:10-21):
  1. Pick the ID up front: `extra.ID = cli.GenerateMessageID()` unless the caller set one.
  2. `sendWithIntent` calls `RecordSendIntent(to, id)` **before** `SendMessage`, and skips it for peer messages (wa/send_intent.go:23-30).
  3. The app wires that callback to `db.RecordLocalSendIntent(canonical chat, id)` (app/app.go:212-214). That inserts `(chat, id, now)` into `local_send_intents` and prunes rows older than 30 days (store/arrivals.go:38-52). This lets an early echo of our own message be recognised as a local send.
  4. If recording fails, the send is aborted.
- **Ambiguous outcome**: if `SendMessage` returns an error, wacli returns the error. It neither retries nor rolls back the intent. The pre-recorded intent plus the fixed message ID mean a message that did go out arrives later as a `DeviceSentMessage` or own echo and is stored as local (app/sync.go:455-461 reconciles PN and LID aliases) **[inferred: the code shows the mechanism, not an explicit "ambiguous" branch]**. After a success, `cmd` stores the row. A store failure is surfaced as a warning, not an error: "The send already succeeded" (cmd/wacli/send_file.go:238-241).
- **Builders in `internal/wa`**:
  - Text: `Conversation` (wa/send.go:17-30).
  - Reaction: `BuildReaction` (wa/send.go:57-69).
  - Revoke (delete for everyone): `BuildRevoke(chat, EmptyJID, id)`, own messages only (wa/send.go:71-83).
  - Delete for me: an app-state patch, not a message (wa/send.go:85-120).
  - Edit: `BuildEdit`, with mentions re-sent in `ExtendedTextMessage.ContextInfo.MentionedJID` (wa/send.go:122-146).
  - Poll: `PollCreationMessage`, `V3` when single-select, `V2` for community announcement groups, with a random 32-byte `MessageSecret` and an optional `EphemeralMessage` wrapper (wa/polls.go:18-83).
  - Poll vote: `BuildPollVote` after the LID rewrite (wa/polls.go:93-118).
  - Generic: `SendProtoMessage[WithExtra]` (wa/send.go:32-55).
- **Builders in `cmd/wacli`** (out of scope, call sites only): file/image/video/audio(ptt)/document (send_file.go), sticker (send_sticker.go:62-68), location (send_location_cmd.go:169), contact (send_contact_cmd.go:278), status to `StatusBroadcastJID` (send_status_cmd.go:139-220), forward (messages_forward.go:83), select/list (send_select_cmd.go:224), and HQ link-preview thumbnail upload `MediaLinkThumbnail` (send_linkpreview_hq.go:135). Business-message *sending* is not in `internal/wa`. `messages_business.go` only parses inbound buttons, templates and interactive/native-flow messages (wa/messages_business.go:10-230).
- **App-state writes** (archive, pin, mute, mark-read, contact save) call `beforeApply` to reserve a persistence ticket and write-ahead marker before whatsmeow can advance its cursor (wa/appstate.go:40-52; app/chat_state.go:74-172; app/contact_save.go:57).

---

## 7. Hard parts for a Baileys port on Workers (all inference)

Everything in this section is my inference from what wacli uses plus my general knowledge of Baileys and Workers. None of it was verified against Baileys source in this task.

1. **Long-lived socket on Workers.** Follow mode is a permanent WebSocket with keepalives, reconnect and backoff. That points to a Durable Object holding an *outbound* WebSocket. Outbound sockets do not hibernate, so the DO stays resident and billed, and an eviction or redeploy drops the session. Baileys uses the Node `ws` package and Node `crypto`/`Buffer`, so it needs `nodejs_compat` plus a socket shim.
2. **Session store.** whatsmeow's sqlstore (Signal sessions, prekeys, sender keys, app-state keys and versions, LID map, contacts) has to become a Baileys `AuthenticationState` keys store backed by DO SQLite or KV. The read-only resolver's raw SQL against `whatsmeow_lid_map`, `whatsmeow_device` and `whatsmeow_contacts` (app/session_resolver.go) has no equivalent and must be rewritten against the new schema. Existing `session.db` files cannot be migrated to Baileys auth state; users must re-pair.
3. **Store interposition.** wacli wraps whatsmeow's contact store, app-state version store and app-state key store (`ContactStoreJournal`, `appStateKeyGuard`) to observe SDK writes in order and to turn empty key shares into errors. Baileys has no contact store; it emits `contacts.upsert` instead. Key-store wrapping is possible at the `SignalKeyStore` get/set level, but the "empty key data" error path must be re-derived.
4. **App-state recovery protocol.** Three pieces have no Baileys equivalent I know of: `FetchAppState` without global dispatch (the `DangerousInternals` variant), `EmitAppStateEventsOnFullSync`, and the peer `BuildAppStateRecoveryRequest` with `AppStateSyncComplete{Recovery}`. Baileys has `resyncAppState` and LTHash checking but emits through its global event bus. The 24 h late-recovery continuation and the generation-marker scheme depend on these hooks.
5. **History-sync tuning.** `DeviceProps.HistorySyncConfig` (days, messages per chat, size MB) at pairing, `ManualHistorySyncDownload`, and `DeleteMedia(MediaHistory)` after processing. Baileys exposes `syncFullHistory` and `shouldSyncHistoryMessage`, but I am not sure it exposes the fine-grained config fields or history-blob deletion. Whole-blob in-memory decode is also risky under the Worker 128 MB memory limit for large initial syncs.
6. **On-demand backfill.** whatsmeow's `BuildHistorySyncRequest` maps to Baileys `fetchMessageHistory`. The LID-then-PN identity retry (#444) and anchor fallback are wacli logic and port as-is.
7. **Keepalive telemetry.** `KeepAliveTimeout{LastSuccess, ErrorCount}` and the `KeepAliveMaxFailTime` constants drive `--stale-threshold`. Baileys only closes the connection on missed pings; there is no equivalent event. The raw `w:p` ping IQ health probe maps to Baileys `query()`.
8. **Message decrypt helpers.** `DecryptSecretEncryptedMessage` (encrypted edits), `DecryptReaction` (encrypted reactions) and `ParseWebMessage` for history items. Baileys has poll-vote decryption (`getAggregateVotesInPollMessage` / `decryptPollVote`), but encrypted edit and encrypted reaction support is uncertain.
9. **Retry and re-request.** `UseRetryMessageStore` requires Baileys' `getMessage` callback backed by persisted sent plaintext. `AutomaticMessageRerequestFromPhone` is roughly Baileys' placeholder resend, but behaviour parity is unknown.
10. **Media on Workers.** There is no filesystem: the temp file, in-place decrypt, rename, `<storeDir>/media` and `HEARTBEAT` need R2 or DO storage. WebCrypto has no streaming AES-CBC (each `decrypt` call checks padding) and no incremental HMAC or SHA. The 100 MiB constant-memory two-pass design needs a JS AES/HMAC implementation (for example @noble) over R2 multipart parts, or a lower cap. Uploads already buffer whole files in wacli; on Workers, 100 MB-class buffers exceed memory.
11. **Calls.** whatsmeow emits 8 call event types plus a raw node for media detection. Baileys' `call` event covers offer, accept, reject, timeout and terminate. Preaccept, transport and relay-latency detail would be lost; acceptable, since wacli only logs them.
12. **Login-state events.** `ClientOutdated`, `TemporaryBan`, `CATRefreshError`, `ManualLoginReconnect`, `PairError` and passkey QR events map imperfectly to Baileys `DisconnectReason` codes. Pair-code failure detection scrapes whatsmeow logs (wa/session.go:53) and needs a different signal.
13. **SSRF-safe webhook client.** Workers `fetch` cannot pin or inspect resolved IPs. Private-address filtering must fall back to hostname checks. A queue with retries (Cloudflare Queues) would be an improvement over the current drop-on-full, no-retry design.
14. **Raw IQ escapes.** `SetProfilePicture` sends a hand-built IQ without `target` (wa/profile.go:14-55). In Baileys this is `query()` or `updateProfilePicture`, which should be fine.
15. **Concurrency model.** wacli relies on goroutines, mutexes and a ticketed persistence sequencer to order app-state writes. A DO's single-threaded event loop with synchronous SQLite simplifies this, but every async gap in Baileys handlers reopens ordering questions.
