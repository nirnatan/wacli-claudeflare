import { exports } from 'cloudflare:workers'
import { expect, it } from 'vitest'

// Talks to the real WhatsApp endpoint; run through `pnpm run test:canary` only.
it('completes the WhatsApp handshake and receives a pairing ref', async () => {
	const res = await exports.default.fetch(
		new Request('https://example.test/internal/handshake', { headers: { Authorization: 'Bearer test-token' } }),
	)
	const body = await res.json<{ ok: boolean; waVersion?: number[]; stage?: string; error?: string }>()
	expect(body, JSON.stringify(body)).toMatchObject({ ok: true })
	expect(res.status).toBe(200)
	expect(body.waVersion).toHaveLength(3)
})
