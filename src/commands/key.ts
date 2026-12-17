import * as v from 'valibot'
import { deleteKey, newApiKey, saveKey, sha256Hex, storedKey } from '../api-key'
import { isoTime } from '../read/time'
import { defineCommand, paramsOf } from './define'

const NONE = paramsOf({})

/** The deployment's API key, kept in the default account's database; only the pages run these ("Auth" in AGENTS.md). */
export const keyCommands = {
	'key.status': defineCommand({
		effect: 'read',
		scope: 'admin', // a read, but the pages' alone: an agent must not learn whether a key exists
		params: NONE,
		run: ({ sql }) => {
			const key = storedKey(sql)
			return { apiKey: key === null ? null : { createdAt: isoTime(key.createdAt), send: key.send } }
		},
	}),
	'key.rotate': defineCommand({
		effect: 'local',
		params: paramsOf({ send: v.optional(v.boolean('send must be a boolean'), false) }), // the owner's choice, made here and kept until the next rotation
		run: async ({ sql }, { send }) => {
			const key = newApiKey()
			const createdAt = Date.now()
			saveKey(sql, { hash: await sha256Hex(key), createdAt, send })
			return { key, createdAt: isoTime(createdAt), send } // the only time the key leaves this object
		},
	}),
	'key.revoke': defineCommand({
		effect: 'local',
		params: NONE,
		run: ({ sql }) => {
			deleteKey(sql)
			return { revoked: true }
		},
	}),
}
