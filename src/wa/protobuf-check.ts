import { proto } from 'baileys'
import { describeError } from './errors'

export type ProtobufCheck = { ok: true } | { ok: false; error: string }

const TEXT = 'x'.repeat(40) // protobufjs writes a string this long with Buffer's utf8Write, which workerd gets wrong (the edge too, measured 2026-12-14)

/** Encodes one message with a 40-character text and decodes it back: `ok` once `Account` has installed the buffer shim, or on a runtime without the bug. Changes nothing; never throws. */
export function checkProtobufLongString(): ProtobufCheck {
	try {
		const bytes = proto.WebMessageInfo.encode({ key: { id: 'PROBE' }, message: { conversation: TEXT } }).finish()
		return proto.WebMessageInfo.decode(bytes).message?.conversation === TEXT ? { ok: true } : { ok: false, error: 'decoded text does not match' }
	} catch (err) {
		return { ok: false, error: describeError(err) }
	}
}
