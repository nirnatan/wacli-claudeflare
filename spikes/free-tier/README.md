# Free tier measurements

The scripts behind the numbers in `PLAN.md`, section "Free tier budget". Run from the repository root. Each was run once, on 2026-12-13 or 2026-12-14, as written below.

The `*.test.ts` scripts need the Workers test pool, which only picks up files under `test/`. Copy one in as `test/spike-<name>.test.ts`, run the command, and delete the copy, because `npm test` would otherwise run it and its coverage gate does not apply to it.

- `rows-written.test.ts` counts `cursor.rowsWritten` for the lean schema: one message row, one FTS5 entry and one chat update, alone and per 100 messages. Run:

  ```bash
  cp spikes/free-tier/rows-written.test.ts test/spike-rows-written.test.ts
  npx vitest run test/spike-rows-written.test.ts --project unit-gateway --disable-console-intercept --reporter verbose | grep -A12 ROWS_WRITTEN
  rm test/spike-rows-written.test.ts
  ```

  It printed 2 for the message row alone, 1 for each FTS5 insert, 1 for the chat update, 4 for a full message and 301 for 100 messages in one transaction.
- `index-rows.test.ts` counts what each index, each guarded write and each FTS5 entry adds to `cursor.rowsWritten`, for the lean store's design. Run it the same way, with `index-rows` in place of `rows-written` and `grep INDEX_ROWS`. It printed 401 for 100 messages with two indexes plus FTS5.
- `store-budget.test.ts` measures the store of PR 5 through its own functions: rows written for each case, the FTS5 shadow rows for 100 messages one event at a time and in one transaction, rows read and time for pages and searches on a fixture of 100,000 messages, and bytes per message with and without `raw`. It imports the fixture builders from `test/store/`, so copy it into `test/`:

  ```bash
  cp spikes/free-tier/store-budget.test.ts test/spike-store-budget.test.ts
  npx vitest run test/spike-store-budget.test.ts --project unit-gateway --disable-console-intercept | grep -A200 STORE_BUDGET
  rm test/spike-store-budget.test.ts
  ```

  On 2026-12-14 it printed: first-run schema 15 rows, repeat 0; new chat 4; text message 4; media message 3; unchanged upsert 0; moving `chats_recent` 2; new contact 3; edit 3; revoke 2; 100 messages and a chat update 402; one message deleted 2; a chat's 100 messages deleted 200; `deleteChat` of 10 text messages 21; an unread delta 1; a mapping fill 2 per row, 0 again; shadow rows 115 for 100 messages both ways; a page of 50 messages or chats 51 rows read; a search 101 rows (36 for 18 matches in a small chat); 0.1 to 0.4 ms a call (the clock ticks in whole ms, ten calls timed together); 295 bytes a message without `raw`, 688 with it. The same numbers came from the external-content FTS5 table and the contentless one that replaced it; only the 100,000-message database differed, 17,887,232 against 18,071,552 bytes. The pass marks are tests (`test/store/budget.test.ts`, `test/store/reads.test.ts`, `test/store/storage.test.ts`), so this script is for the numbers, not the gate. Since PR 6 the storage case builds its rows through `ingest`: 287 bytes a message without `raw` and 683 with it (the payload 358), in `test/store/storage.test.ts` too.
- `gateway-cpu.test.ts` times the gateway's QR page in local workerd, before and after the `Account` object took over drawing the QR. The account is a stub, so only the gateway's work is timed. Run:

  ```bash
  cp spikes/free-tier/gateway-cpu.test.ts test/spike-gateway-cpu.test.ts
  npx vitest run test/spike-gateway-cpu.test.ts --project unit-gateway --disable-console-intercept | grep GATEWAY_CPU
  rm test/spike-gateway-cpu.test.ts
  ```

  On 2026-12-14, over 5 runs, the page with a QR took 1.30 to 1.35 ms warm before and 0.032 to 0.038 ms after. Drawing the QR alone took 1.30 to 1.36 ms. workerd's clock ticks in whole ms. A first load after the change read 0 to 1 ms. A first load before the change read 5 to 6 ms when it ran first, on `36e08c3`. In this script it reads 2 ms, because the "after" load already warmed the page code.

  The earlier Node script is gone. Its bundle no longer ran in Node, because the page now loads Baileys (a dynamic `require` of `crypto`) and `tokenMatches` uses workerd's `crypto.subtle.timingSafeEqual`.

  **On the edge.** Local CPU is not edge CPU (`AGENTS.md`, "Testing lessons"). Run `npx wrangler tail wacli-claudeflare --format json > tail.json`, start a QR pairing on `/ui`, load `/ui/accounts/<account>` 20 times one second apart, cancel, and stop the tail. Read `cpuTime` of the gateway invocations whose `event.request.url` ends in that path: `jq -r 'select(.event.request.url? // "" | endswith("/ui/accounts/<account>")) | .cpuTime' tail.json | sort -n`. The pass mark is under 8 ms at the maximum. On 2026-12-14 it read 5 to 40 ms, median 19 ms, before this change and 0 to 5 ms, median 1 ms, after it.

## What the wacli schema measured

`rows-written.test.ts` once also measured wacli's own store port. That code is gone. Its figures, for one write each: 19 rows for a plain message, 22 for a message from me, 23 for a quoted reply with 2 mentions, 18 for a reaction and 18 for an edit. 100 plain messages in one transaction wrote 1,800 rows. They are why the plan uses a lean schema. To rerun them, check out `8fd0170`, the last commit with both this script's full version and `src/store/` (`6d303bd` has the store but not the script). Copy the script to `test/store/rows-written.test.ts` and run `npx vitest run test/store/rows-written.test.ts --project unit-store --disable-console-intercept --reporter verbose`. The `unit-store` project exists only in those commits.
