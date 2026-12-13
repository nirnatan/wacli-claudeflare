import { Account } from './account'

export { Account }

const BAILEYS_VERSION = '7.0.0-rc14'
const encoder = new TextEncoder()

async function digest(value: string): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))
}

// Hashing first makes both inputs the same length, so the comparison leaks nothing about the token.
async function tokenMatches(presented: string, expected: string): Promise<boolean> {
	const [a, b] = await Promise.all([digest(presented), digest(expected)])
	return crypto.subtle.timingSafeEqual(a, b)
}

function bearerToken(request: Request): string {
	const match = /^Bearer (.+)$/.exec(request.headers.get('Authorization') ?? '')
	return match?.[1] ?? ''
}

export default {
	async fetch(request, env): Promise<Response> {
		if (!env.API_TOKEN) return Response.json({ error: 'server misconfigured' }, { status: 500 })
		if (!(await tokenMatches(bearerToken(request), env.API_TOKEN))) {
			return Response.json({ error: 'unauthorized' }, { status: 401 })
		}

		const { pathname } = new URL(request.url)
		if (request.method === 'GET' && pathname === '/v1/version') {
			return Response.json({ name: 'wacli-claudeflare', baileys: BAILEYS_VERSION })
		}
		if (request.method === 'GET' && pathname === '/internal/handshake') {
			const result = await env.ACCOUNT.getByName('default').handshake()
			return Response.json(result, { status: result.ok ? 200 : 502 })
		}
		return Response.json({ error: 'not found' }, { status: 404 })
	},
} satisfies ExportedHandler<Env>
