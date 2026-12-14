import { proto } from 'baileys'
import { describeError } from './errors'

export type ProtobufCheck = { ok: true } | { ok: false; error: string }

const TEXT = 'x'.repeat(40) // protobufjs writes a string this long with Buffer's utf8Write, which local workerd gets wrong

/** Encodes one message with a 40-character text with the runtime's Buffer as it is (the service installs no buffer shim), and decodes it back. Changes nothing; never throws. */
export function checkProtobufLongString(): ProtobufCheck {
	try {
		const bytes = proto.WebMessageInfo.encode({ key: { id: 'PROBE' }, message: { conversation: TEXT } }).finish()
		return proto.WebMessageInfo.decode(bytes).message?.conversation === TEXT ? { ok: true } : { ok: false, error: 'decoded text does not match' }
	} catch (err) {
		return { ok: false, error: describeError(err) }
	}
}
