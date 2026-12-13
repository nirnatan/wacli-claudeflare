# Free tier measurements

The three scripts behind the numbers in `PLAN.md`, section "Free tier budget". Run from the repository root.

- `rows-written.test.ts` counts `cursor.rowsWritten` for store writes and for a lean messages table with FTS5. Copy it into `test/store/`, then run `npx vitest run --project unit-store --disable-console-intercept test/store/rows-written.test.ts`, and delete the copy.
- `gateway-cpu.ts` times the QR drawing, the account page, and the cookie HMAC in Node, as a proxy for the gateway's CPU per request. Run `npx esbuild spikes/free-tier/gateway-cpu.ts --bundle --platform=node --format=esm --outfile=/tmp/gateway-cpu.mjs && node /tmp/gateway-cpu.mjs`.
- `index-rows.test.ts` counts what each index, each guarded write and each FTS5 entry adds to `cursor.rowsWritten`, for the lean store's design. Run it the same way as `rows-written.test.ts`.
