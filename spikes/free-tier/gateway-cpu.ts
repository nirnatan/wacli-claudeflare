import { qrSvg } from '../../src/ui/qr'
import { accountPage, signInPage } from '../../src/ui/views'
import { issueSession } from '../../src/ui/session-cookie'
import { randomBytes } from 'node:crypto'
const b64 = (n: number) => randomBytes(n).toString('base64')
const qr = `2@${b64(60)},${b64(32)},${b64(32)},${b64(32)},1` // shape of a Baileys QR: ref, noise key, identity key, adv secret
const status = { state: { kind: 'pairing' }, pairing: { stage: 'offered', offer: { method: 'qr', qr } } } as never
const mode = { mode: 'read-only' } as never
const secret = b64(48)
async function time(label: string, n: number, fn: () => unknown) {
  for (let i = 0; i < 50; i++) await fn()
  const t = performance.now(); for (let i = 0; i < n; i++) await fn(); const per = (performance.now() - t) / n
  const cold = performance.now(); await fn(); const one = performance.now() - cold
  console.log(label.padEnd(46), 'mean', per.toFixed(3), 'ms   single after warmup', one.toFixed(3), 'ms')
}
const coldStart = performance.now(); qrSvg(qr); console.log('first qrSvg call (cold JIT)'.padEnd(46), (performance.now() - coldStart).toFixed(3), 'ms')
const c2 = performance.now(); String(accountPage('default', status, mode)); console.log('first accountPage QR render (cold JIT)'.padEnd(46), (performance.now() - c2).toFixed(3), 'ms')
console.log('qr text length', qr.length, 'svg bytes', qrSvg(qr)?.length)
await time('qrSvg', 2000, () => qrSvg(qr))
await time('accountPage with QR (render to string)', 2000, () => String(accountPage('default', status, mode)))
await time('signInPage', 5000, () => String(signInPage()))
await time('issueSession (HMAC sign)', 2000, () => issueSession(secret, Date.now()))
