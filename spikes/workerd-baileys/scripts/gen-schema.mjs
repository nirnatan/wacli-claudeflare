// Copies wacli's schema and FTS DDL out of a wacli clone so the SQL spike runs wacli's own statements.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
const clone = process.argv[2]
if (!clone) throw new Error('usage: node scripts/gen-schema.mjs <path-to-wacli-clone>')
const schema = readFileSync(clone + '/internal/store/schema.sql', 'utf8')
const mig = readFileSync(clone + '/internal/store/migrations.go', 'utf8')
const fts = mig.match(/CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5\([\s\S]*?\)\n/)[0]
const triggers = mig.match(/CREATE TRIGGER messages_ai[\s\S]*?WHERE new\.deleted_at IS NULL;\n\t\tEND;/)[0]
mkdirSync('src/gen', { recursive: true })
writeFileSync('src/gen/schema.js', `export const schema=${JSON.stringify(schema)};\nexport const fts=${JSON.stringify(fts)};\nexport const triggers=${JSON.stringify(triggers)};\n`)
