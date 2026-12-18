/** The largest file a download will fetch or pass on. A guess until PR 10's live check reads the Account's CPU on the edge for a large file: local CPU understated the edge 6 to 9 times for PBKDF2 (`PLAN.md`, "Media on demand"). */
export const MEDIA_MAX_BYTES = 25 * 1_048_576

/** A file up to this size is fetched, decrypted and checked whole before the first byte goes out, so a bad MAC is a clean 502. A larger one streams, and a bad MAC aborts the stream after the bytes it had already sent. */
export const MEDIA_BUFFER_BYTES = 1_048_576

/** The largest image an MCP result carries inline. It is decrypted and base64-encoded in the object, and the gateway only places the string into the result; 512 KiB is a guess until the base64 and the result's size are measured on the edge (`PLAN.md`, PR 10 Perf). A larger one goes to the `wa` command. */
export const MEDIA_INLINE_BYTES = 512 * 1_024

/** The longest a download may take from the request to the CDN until its last byte. */
export const MEDIA_TIMEOUT_MS = 60_000

/** Downloads one object holds open at once. Each buffers up to `MEDIA_BUFFER_BYTES` or streams `MEDIA_MAX_BYTES` through memory, and a sync runs in the same 128 MB. */
export const MEDIA_CONCURRENT = 4

/** What a refused download tells its caller to wait. */
export const MEDIA_RETRY_SECONDS = 5
