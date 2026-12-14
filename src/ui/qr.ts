import { encode } from 'uqr'
import type { Offer, StatusResult } from '../wa/session'

const BORDER = 4

/** One stroke per run of dark modules in a row, instead of one square per module. Undefined when the text does not fit in a QR code. */
export function qrSvg(text: string): string | undefined {
	let rows: boolean[][]
	try {
		rows = encode(text, { border: BORDER }).data
	} catch {
		return undefined
	}
	const size = rows.length
	let path = ''
	rows.forEach((row, y) => {
		for (let x = 0; x < size; x++) {
			if (!row[x]) continue
			const start = x
			while (row[x + 1]) x++
			path += `M${start} ${y}h${x - start + 1}`
		}
	})
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}"><rect width="${size}" height="${size}" fill="#fff"/><path stroke="#000" transform="translate(0 .5)" d="${path}"/></svg>`
}

const drawn = new WeakMap<Offer, string | undefined>() // keyed by the session's offer object, so a drawing lives exactly as long as its QR

/** Adds the drawing to a status that offers a QR, once per QR. The `Account` runs it: on the edge, drawing took more than the gateway's 10 ms of CPU. */
export function withQrSvg(status: StatusResult): StatusResult {
	if (!('pairing' in status) || status.pairing.stage !== 'offered' || status.pairing.offer.method !== 'qr') return status
	const { offer } = status.pairing
	if (!drawn.has(offer)) drawn.set(offer, qrSvg(offer.qr))
	return { ...status, pairing: { stage: 'offered', offer: { ...offer, svg: drawn.get(offer) } } }
}
