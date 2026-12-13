import { DurableObject } from 'cloudflare:workers'
import { runCryptoSpike } from './cryptospike.js'
import { runSqlSpike } from './sqlspike.js'
import makeWASocket, { initAuthCreds, fetchLatestWaWebVersion } from 'baileys'

const logs = []
const rec = lvl => (...a) => { if (logs.length < 60) logs.push(lvl + ' ' + a.map(x => { try { return typeof x === 'string' ? x : JSON.stringify(x, (k, v) => (v && v.type === 'Buffer') ? '[buf ' + v.data.length + ']' : (v instanceof Uint8Array ? '[u8 ' + v.length + ']' : v)) } catch { return String(x) } }).join(' ').slice(0, 400)) }
const silent = { level: 'trace', child() { return silent }, trace: rec('T'), debug: rec('D'), info: rec('I'), warn: rec('W'), error: rec('E'), fatal: rec('F') }

export class WaSession extends DurableObject {
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === '/crypto') { try { return Response.json(runCryptoSpike(Number(url.searchParams.get('mb') || 32))) } catch (e) { return Response.json({ ok: false, error: String(e) }) } }
    if (url.pathname === '/sql') return Response.json(runSqlSpike(this.ctx.storage.sql, this.ctx.storage, Number(url.searchParams.get('n') || 20000)))
    if (url.pathname !== '/qr') return new Response('try /qr', { status: 404 })
    const t0 = Date.now()
    logs.length = 0
    const events = []
    const mem = new Map()
    const keys = {
      async get(type, ids) { const out = {}; for (const id of ids) { const v = mem.get(type + ':' + id); if (v) out[id] = v } return out },
      async set(data) { for (const type in data) for (const id in data[type]) { const v = data[type][id]; if (v) mem.set(type + ':' + id, v); else mem.delete(type + ':' + id) } }
    }
    const ver = await fetchLatestWaWebVersion({})
    const verMs = Date.now() - t0
    let sock
    try {
      sock = makeWASocket({ version: ver.version, auth: { creds: initAuthCreds(), keys }, logger: silent, syncFullHistory: false, markOnlineOnConnect: false })
    } catch (e) {
      return Response.json({ ok: false, stage: 'makeWASocket', error: String(e && e.stack || e) }, { status: 500 })
    }
    const result = await new Promise(resolve => {
      const timer = setTimeout(() => resolve({ ok: false, stage: 'timeout' }), 25000)
      sock.ev.on('connection.update', u => {
        events.push({ ms: Date.now() - t0, connection: u.connection, hasQr: !!u.qr, err: u.lastDisconnect ? String(u.lastDisconnect.error) : undefined })
        if (u.qr) { clearTimeout(timer); resolve({ ok: true, qrParts: u.qr.split(',').length, qrLen: u.qr.length }) }
        else if (u.connection === 'close') { clearTimeout(timer); resolve({ ok: false, stage: 'closed' }) }
      })
    })
    try { sock.end(undefined) } catch {}
    return Response.json({ ...result, totalMs: Date.now() - t0, ver, verMs, events, logs })
  }
}

export default {
  fetch(req, env) { return env.WA.get(env.WA.idFromName('default')).fetch(req) }
}
