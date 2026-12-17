import { vi } from 'vitest'

const encoder = new TextEncoder()

export const b64url = (bytes: ArrayBuffer | Uint8Array): string => {
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
	return btoa(String.fromCharCode(...view)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const RSA = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }

export interface Signer {
	readonly kid: string
	readonly privateKey: CryptoKey
	readonly jwk: JsonWebKey & { kid: string }
	readonly spki: ArrayBuffer
}

/** A real RSA key pair, as the team's Access keys are. */
export async function makeSigner(kid: string): Promise<Signer> {
	const { privateKey, publicKey } = (await crypto.subtle.generateKey(RSA, true, ['sign', 'verify'])) as CryptoKeyPair
	const jwk = { ...((await crypto.subtle.exportKey('jwk', publicKey)) as JsonWebKey), kid, alg: 'RS256', use: 'sig' }
	return { kid, privateKey, jwk, spki: (await crypto.subtle.exportKey('spki', publicKey)) as ArrayBuffer }
}

export const jwks = (...signers: Signer[]) => ({ keys: signers.map((signer) => signer.jwk) })

export const encodeToken = (header: object, payload: object, signature: string): string => `${b64url(encoder.encode(JSON.stringify(header)))}.${b64url(encoder.encode(JSON.stringify(payload)))}.${signature}`

/** Signs `header.payload` with the key as RS256 unless told otherwise. */
export async function sign(header: object, payload: object, key: CryptoKey): Promise<string> {
	const input = encodeToken(header, payload, '').slice(0, -1)
	return `${input}.${b64url(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(input)))}`
}

/** The claims of an Access identity token for a person. */
export const claims = (issuer: string, audience: string, nowMs: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
	aud: [audience],
	email: 'owner@example.test',
	exp: Math.floor(nowMs / 1000) + 300,
	iat: Math.floor(nowMs / 1000),
	nbf: Math.floor(nowMs / 1000),
	iss: issuer,
	type: 'app',
	identity_nonce: 'n',
	sub: 'user-id',
	country: 'XX',
	...over,
})

export const certsUrl = (issuer: string): string => `${issuer}/cdn-cgi/access/certs`

/** Answers the certs URL of `issuer` with `body` and refuses every other fetch. */
export function stubCerts(issuer: string, body: () => unknown) {
	return vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
		const url = input instanceof Request ? input.url : String(input)
		return Promise.resolve(url === certsUrl(issuer) ? Response.json(body()) : new Response('no', { status: 502 }))
	})
}
