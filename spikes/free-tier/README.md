# Free tier measurements

The three scripts behind the numbers in `PLAN.md`, section "Free tier budget". Run from the repository root. Each was run once on 2026-12-13 as written below.

The two `*.test.ts` scripts need the Workers test pool, which only picks up files under `test/`. Copy one in as `test/spike-<name>.test.ts`, run the command, and delete the copy, because `npm test` would otherwise run it and its coverage gate does not apply to it.

- `rows-written.test.ts` counts `cursor.rowsWritten` for the lean schema: one message row, one FTS5 entry and one chat update, alone and per 100 messages. Run:

  ```bash
  cp spikes/free-tier/rows-written.test.ts test/spike-rows-written.test.ts
  npx vitest run test/spike-rows-written.test.ts --project unit-gateway --disable-console-intercept --reporter verbose | grep -A12 ROWS_WRITTEN
  rm test/spike-rows-written.test.ts
  ```

  It printed 2 for the message row alone, 1 for each FTS5 insert, 1 for the chat update, 4 for a full message and 301 for 100 messages in one transaction.
- `index-rows.test.ts` counts what each index, each guarded write and each FTS5 entry adds to `cursor.rowsWritten`, for the lean store's design. Run it the same way, with `index-rows` in place of `rows-written` and `grep INDEX_ROWS`. It printed 401 for 100 messages with two indexes plus FTS5.
- `gateway-cpu.ts` times the QR drawing, the account page, and the cookie HMAC in Node, as a proxy for the gateway's CPU per request. Run `npx esbuild spikes/free-tier/gateway-cpu.ts --bundle --platform=node --format=esm --outfile=/tmp/gateway-cpu.mjs && node /tmp/gateway-cpu.mjs`.

## What the wacli schema measured

`rows-written.test.ts` once also measured wacli's own store port. That code is gone. Its figures, for one write each: 19 rows for a plain message, 22 for a message from me, 23 for a quoted reply with 2 mentions, 18 for a reaction and 18 for an edit. 100 plain messages in one transaction wrote 1,800 rows. They are why the plan uses a lean schema. To rerun them, check out `8fd0170`, the last commit with both this script's full version and `src/store/` (`6d303bd` has the store but not the script). Copy the script to `test/store/rows-written.test.ts` and run `npx vitest run test/store/rows-written.test.ts --project unit-store --disable-console-intercept --reporter verbose`. The `unit-store` project exists only in those commits.
