// Setup file for the unit projects: a socket the test did not fake is an error, never a connection to WhatsApp. Only the canary project skips it.
import { vi } from 'vitest'

vi.mock('../src/wa/socket-options', async (importOriginal) => ({
	...(await importOriginal<typeof import('../src/wa/socket-options')>()),
	createWaSocket: () => Promise.reject(new Error('tests must install a fake socket with useFake')),
}))
