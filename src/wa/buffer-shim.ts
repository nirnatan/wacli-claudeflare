// workerd's `Buffer.prototype.utf8Write(string, offset)` takes the whole buffer's length as the default length instead of what is left after
// the offset, so it throws "length is out of range" for every offset above 0. protobufjs calls it that way for each string of 40
// characters or more, so `proto.*.encode(...).finish()` fails for any message with a long enough text.

/** `utf8Write` is in Node and workerd but not in @types/node. */
export type Utf8Write = (this: Buffer, string: string, offset?: number, length?: number) => number
export interface HasUtf8Write {
	utf8Write: Utf8Write
}

const probe = (utf8Write: Utf8Write): boolean => {
	try {
		Reflect.apply(utf8Write, Buffer.alloc(8), ['abc', 2]) // 3 bytes fit in the 6 left; a default length of the whole buffer (8) does not
		return true
	} catch {
		return false
	}
}

/** Gives `utf8Write` Node's default length when the runtime lacks it, and says how to undo that. A runtime that has it is left alone. */
export function installBufferShim(prototype = Buffer.prototype as HasUtf8Write): () => void {
	const original = prototype.utf8Write
	if (probe(original)) return () => {}
	prototype.utf8Write = function (this: Buffer, string: string, offset = 0, length = this.length - offset) {
		return original.call(this, string, offset, length)
	}
	return () => {
		prototype.utf8Write = original
	}
}
