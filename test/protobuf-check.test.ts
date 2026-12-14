import { proto } from 'baileys'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installBufferShim } from '../src/wa/buffer-shim'
import { checkProtobufLongString } from '../src/wa/protobuf-check'

let restore = () => {}
afterEach(() => {
	restore()
	restore = () => {}
	vi.restoreAllMocks()
})

describe('checkProtobufLongString', () => {
	it('fails on this runtime as it is, with the runtime\'s own error', () => {
		expect(checkProtobufLongString()).toEqual({ ok: false, error: expect.stringContaining('The value of "length" is out of range') })
	})

	it('passes once the buffer shim is on, so it tells the two runtimes apart', () => {
		restore = installBufferShim()
		expect(checkProtobufLongString()).toEqual({ ok: true })
	})

	it('fails when the text does not come back, and never throws', () => {
		restore = installBufferShim()
		vi.spyOn(proto.WebMessageInfo, 'decode').mockReturnValueOnce(proto.WebMessageInfo.fromObject({ key: { id: 'PROBE' }, message: { conversation: 'short' } }))
		expect(checkProtobufLongString()).toEqual({ ok: false, error: 'decoded text does not match' })
	})
})
