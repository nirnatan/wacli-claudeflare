// CPU of Baileys' own history chunk handling in Node (inflate, decode, processHistoryMessage): node spikes/first-sync-cpu/history-decode.mjs 400 50
import { deflateSync, inflateSync } from 'node:zlib'
import { proto, processHistoryMessage } from 'baileys'

const chats = Number(process.argv[2] ?? 400)
const perChat = Number(process.argv[3] ?? 50)
const conversations = Array.from({ length: chats }, (_v, c) => {
	const id = `1555${String(1_000_000 + c)}@s.whatsapp.net`
	return { id, name: `Chat ${c}`, messages: Array.from({ length: perChat }, (_w, m) => ({ message: { key: { remoteJid: id, fromMe: m % 3 === 0, id: `3EB0${c}x${m}` }, messageTimestamp: 1_765_000_000 + m, message: { conversation: `a history message of ordinary length, number ${m} in chat ${c}` } } })) }
})
const compressed = deflateSync(proto.HistorySync.encode({ syncType: proto.HistorySync.HistorySyncType.RECENT, conversations, progress: 100 }).finish())
const cpu0 = process.cpuUsage()
const t0 = performance.now()
const decoded = proto.HistorySync.decode(inflateSync(compressed))
const t1 = performance.now()
const data = processHistoryMessage(decoded)
const t2 = performance.now()
const cpu = process.cpuUsage(cpu0)
console.log(JSON.stringify({ chats, messages: data.messages.length, compressedKb: Math.round(compressed.length / 1024), decodeMs: Math.round(t1 - t0), processMs: Math.round(t2 - t1), cpuMs: Math.round((cpu.user + cpu.system) / 1000) }))
