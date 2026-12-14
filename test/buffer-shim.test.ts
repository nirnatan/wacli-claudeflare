import { runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { proto } from 'baileys'
import { afterEach, describe, expect, it } from 'vitest'
import { installBufferShim } from '../src/wa/buffer-shim'
import type { HasUtf8Write, Utf8Write } from '../src/wa/buffer-shim'

const bufferWith = (): Buffer & HasUtf8Write => Buffer.alloc(20) as Buffer & HasUtf8Write
const runtimePrototype = Buffer.prototype as unknown as HasUtf8Write
const RUNTIME_UTF8_WRITE = runtimePrototype.utf8Write // as the runtime made it, before an account object or a test put the shim on
const removeShim = () => {
	runtimePrototype.utf8Write = RUNTIME_UTF8_WRITE
}

const message = (length: number): proto.IWebMessageInfo => ({ key: { remoteJid: '15550001111@s.whatsapp.net', id: 'X', fromMe: false }, message: { conversation: 'h'.repeat(length) } })
const encode = (info: proto.IWebMessageInfo): Uint8Array => proto.WebMessageInfo.encode(proto.WebMessageInfo.fromObject(info)).finish()

let restore = () => {}
afterEach(() => {
	restore()
	removeShim()
})

describe('the runtime', () => {
	it('fails to encode a protobuf message with a long string, until the shim is installed', () => {
		removeShim()
		expect(() => encode(message(40))).toThrow('The value of "length" is out of range')
		expect(() => encode(message(300))).toThrow('The value of "length" is out of range')
		expect(encode(message(39))).toBeInstanceOf(Uint8Array) // below 40 characters protobufjs does not call utf8Write
		restore = installBufferShim()
		expect(proto.WebMessageInfo.decode(encode(message(300))).message?.conversation).toBe('h'.repeat(300))
	})
})

describe('an account object', () => {
	it('installs the shim before anything can encode, so a long string encodes in the pool as it does on the edge', async () => {
		removeShim()
		expect(() => encode(message(300))).toThrow('The value of "length" is out of range')
		await runInDurableObject(env.ACCOUNT.getByName(`shim-${crypto.randomUUID()}`), () => {})
		expect(runtimePrototype.utf8Write).not.toBe(RUNTIME_UTF8_WRITE)
		expect(proto.WebMessageInfo.decode(encode(message(300))).message?.conversation).toBe('h'.repeat(300))
	})
})

describe('installBufferShim', () => {
	it('encodes and decodes strings of every length, with accents and emoji, byte for byte', () => {
		restore = installBufferShim()
		for (const text of ['h'.repeat(39), 'h'.repeat(40), 'h'.repeat(41), 'h'.repeat(5_000), 'café au lait '.repeat(20), '👍🎉'.repeat(30), 'é'.repeat(100)]) {
			const decoded = proto.WebMessageInfo.decode(encode({ ...message(0), message: { conversation: text } }))
			expect(decoded.message?.conversation).toBe(text)
		}
	})

	it('writes at the offset it is given and returns the bytes written', () => {
		restore = installBufferShim()
		const buffer = bufferWith()
		expect(buffer.utf8Write('héllo', 3)).toBe(6)
		expect(buffer.subarray(3, 9).toString()).toBe('héllo')
		expect(buffer.utf8Write('abc', 0, 2)).toBe(2) // an explicit length is still honoured
		expect(buffer.subarray(0, 3).toString('latin1')).toBe('ab\u0000')
		expect((Buffer.alloc(4) as Buffer & HasUtf8Write).utf8Write('abcdefgh')).toBe(4) // and so is the end of the buffer
	})

	it('installs once: a second call leaves the first in place and undoing it undoes it for both', () => {
		restore = installBufferShim()
		const patched = runtimePrototype.utf8Write
		const second = installBufferShim()
		expect(runtimePrototype.utf8Write).toBe(patched)
		second()
		expect(runtimePrototype.utf8Write).toBe(patched)
	})

	it('leaves a runtime whose utf8Write is right as it is', () => {
		const right = function (this: Buffer, string: string, offset = 0, length = this.length - offset) {
			return Buffer.prototype.write.call(this, string, offset, length)
		}
		const prototype = { utf8Write: right as Utf8Write }
		expect(installBufferShim(prototype)()).toBeUndefined()
		expect(prototype.utf8Write).toBe(right)
	})

	it('replaces a utf8Write that is wrong, and puts it back when undone', () => {
		const wrong = function (this: Buffer, string: string, offset = 0, length = this.length) {
			if (length > this.length - offset) throw new RangeError('The value of "length" is out of range') // what workerd does
			return Buffer.prototype.write.call(this, string, offset, length)
		}
		const prototype = { utf8Write: wrong as Utf8Write }
		const undo = installBufferShim(prototype)
		expect(prototype.utf8Write).not.toBe(wrong)
		expect(Reflect.apply(prototype.utf8Write, Buffer.alloc(10), ['abc', 4])).toBe(3)
		undo()
		expect(prototype.utf8Write).toBe(wrong)
	})
})
