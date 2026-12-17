// CPU of Baileys' own app-state decode in Node, for N mutations: node spikes/first-sync-cpu/app-state-decode.mjs 3000
import { randomBytes } from 'node:crypto'
import { encodeSyncdPatch, decodeSyncdSnapshot, newLTHashState, processSyncAction, makeEventBuffer, proto } from 'baileys'

const n = Number(process.argv[2] ?? 3000)
const keyId = randomBytes(6).toString('base64')
const key = proto.Message.AppStateSyncKeyData.fromObject({ keyData: randomBytes(32), timestamp: 1 })
const getKey = async (id) => (id === keyId ? key : undefined)
const logger = { level: 'silent', child: () => logger, trace() {}, debug() {}, info() {}, warn() {}, error() {} }

const records = []
let state = newLTHashState()
for (let i = 0; i < n; i++) {
	const jid = `1555${String(1_000_000 + i)}@s.whatsapp.net`
	const { patch, state: next } = await encodeSyncdPatch({ type: 'regular_low', index: ['archive', jid], syncAction: { timestamp: 1, archiveChatAction: { archived: true } }, apiVersion: 3, operation: proto.SyncdMutation.SyncdOperation.SET }, keyId, { ...state, indexValueMap: {} }, getKey)
	state = next
	records.push(patch.mutations[0].record)
}
const snapshot = proto.SyncdSnapshot.decode(proto.SyncdSnapshot.encode({ version: { version: n }, records, mac: Buffer.alloc(32), keyId: { id: Buffer.from(keyId, 'base64') } }).finish())
const ev = makeEventBuffer(logger)
let events = 0
ev.on('chats.update', (u) => (events += u.length))
const cpu0 = process.cpuUsage()
const t0 = performance.now()
const { mutationMap } = await decodeSyncdSnapshot('regular_low', snapshot, getKey, undefined, false, logger)
const t1 = performance.now()
for (const m of Object.values(mutationMap)) processSyncAction(m, ev, { id: '15550000000@s.whatsapp.net' }, { accountSettings: { unarchiveChats: false } }, logger)
const t2 = performance.now()
const cpu = process.cpuUsage(cpu0)
console.log(JSON.stringify({ mutations: n, decodeMs: Math.round(t1 - t0), processMs: Math.round(t2 - t1), cpuMs: Math.round((cpu.user + cpu.system) / 1000), events }))
