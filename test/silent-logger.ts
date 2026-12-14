import type { BaileysLogger } from '../src/wa/socket-options'

/** For Baileys code a test runs outside a connection (a store, a buffer, a socket to a closed port), whose warnings no test reads. */
export const silentLogger: BaileysLogger = {
	level: 'silent',
	child: () => silentLogger,
	trace() {},
	debug() {},
	info() {},
	warn() {},
	error() {},
}
