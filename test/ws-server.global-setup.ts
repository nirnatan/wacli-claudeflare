import { WebSocketServer } from 'ws'
import type { TestProject } from 'vitest/node'

declare module 'vitest' {
	interface ProvidedContext {
		wsPort: number
	}
}

// Behaviour is selected by request path, so each test drives the server from the shim's side.
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
	const server = new WebSocketServer({ host: '127.0.0.1', port: 0, verifyClient: ({ req }: { req: { url?: string } }) => req.url !== '/refuse' })
	await new Promise<void>((resolve) => server.once('listening', resolve))

	server.on('connection', (socket, request) => {
		const path = request.url ?? '/'
		if (path === '/echo') {
			socket.on('message', (data, isBinary) => socket.send(data, { binary: isBinary }))
		} else if (path === '/origin') {
			socket.send(String(request.headers.origin))
		} else if (path === '/push') {
			socket.send(Buffer.from([0, 1, 2, 253, 254, 255]))
		} else if (path === '/close') {
			socket.close(4001, 'bye')
		}
	})

	const address = server.address()
	if (address === null || typeof address === 'string') throw new Error('test server has no port')
	project.provide('wsPort', address.port)

	return async () => {
		for (const client of server.clients) client.terminate()
		await new Promise<void>((resolve) => server.close(() => resolve()))
	}
}
