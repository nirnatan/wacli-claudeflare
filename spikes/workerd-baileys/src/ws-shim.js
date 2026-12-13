// `ws` stand-in backed by workerd's fetch-upgrade WebSocket, so custom headers (Origin) can be set.
import { EventEmitter } from 'node:events'
import { Buffer } from 'node:buffer'
export default class WebSocket extends EventEmitter {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  constructor(url, opts = {}) {
    super()
    this.readyState = WebSocket.CONNECTING
    const httpUrl = String(url).replace(/^wss:/, 'https:').replace(/^ws:/, 'http:')
    const headers = { Upgrade: 'websocket', ...(opts.headers || {}) }
    if (opts.origin) headers.Origin = opts.origin
    fetch(httpUrl, { headers }).then(resp => {
      const sock = resp.webSocket
      if (!sock) throw new Error('no websocket in response, status ' + resp.status)
      sock.binaryType = 'arraybuffer'
      sock.accept()
      this.sock = sock
      this.readyState = WebSocket.OPEN
      sock.addEventListener('message', ev => {
        const d = ev.data
        this.emit('message', typeof d === 'string' ? Buffer.from(d) : Buffer.from(d))
      })
      sock.addEventListener('close', ev => {
        this.readyState = WebSocket.CLOSED
        this.emit('close', ev.code, ev.reason)
      })
      sock.addEventListener('error', ev => this.emit('error', ev.error || new Error('websocket error')))
      this.emit('open')
    }).catch(err => {
      this.readyState = WebSocket.CLOSED
      this.emit('error', err)
      this.emit('close', 1006, String(err))
    })
  }
  send(data, cb) {
    try { this.sock.send(data); cb && cb() } catch (e) { if (cb) cb(e); else throw e }
  }
  close(code, reason) {
    if (this.readyState >= WebSocket.CLOSING) return
    this.readyState = WebSocket.CLOSING
    if (this.sock) this.sock.close(code || 1000, reason)
    else { this.readyState = WebSocket.CLOSED; this.emit('close', 1000, '') }
  }
  terminate() { this.close() }
}
export { WebSocket }
