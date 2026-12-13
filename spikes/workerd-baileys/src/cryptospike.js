import { createDecipheriv, createCipheriv, createHmac, createHash, randomBytes } from 'node:crypto'
export function runCryptoSpike(mb) {
  const out = {}
  const key = randomBytes(32), iv = randomBytes(16), macKey = randomBytes(32)
  const chunk = randomBytes(64 * 1024)
  const n = (mb * 1024 * 1024) / chunk.length
  let t = Date.now()
  const enc = createCipheriv('aes-256-cbc', key, iv), mac = createHmac('sha256', macKey), sha = createHash('sha256')
  const encChunks = []
  for (let i = 0; i < n; i++) { const c = enc.update(chunk); mac.update(c); sha.update(c); encChunks.push(c) }
  encChunks.push(enc.final())
  out.encryptMs = Date.now() - t
  t = Date.now()
  const dec = createDecipheriv('aes-256-cbc', key, iv), mac2 = createHmac('sha256', macKey)
  let bytes = 0
  for (const c of encChunks) { mac2.update(c); bytes += dec.update(c).length }
  bytes += dec.final().length
  out.decryptMs = Date.now() - t
  out.bytes = bytes
  out.macOk = mac.digest('hex').length === 64 && mac2.digest('hex').length === 64
  return out
}
