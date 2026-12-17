import * as v from 'valibot'
import { deleteKey, newApiKey, saveKey, sha256Hex, storedKey } from '../api-key'
import { isoTime } from '../read/time'
import { SessionError } from '../wa/errors'
import { defineCommand, paramsOf } from './define'

/** The deployment's API key, kept in the default account's database; only the pages run these ("Auth" in AGENTS.md). */
export const keyCommands = {
	'key.rotate': defineCommand({
		effect: 'local',
		params: paramsOf({
			send: v.optional(v.boolean('send must be a boolean'), false), // the owner's choice, made here and kept until the next rotation
			replace: v.optional(v.boolean('replace must be a boolean'), false),
		}),
		run: async ({ sql }, { send, replace }) => {
			const key = newApiKey()
			const createdAt = Date.now()
			const hash = await sha256Hex(key)
			if (!replace && storedKey(sql) !== null) throw new SessionError('conflict', 'a key already exists: pass replace to replace it') // no await since the hash, so nothing writes between this check and the save
			saveKey(sql, { hash, createdAt, send })
			return { key, createdAt: isoTime(createdAt), send } // the only time the key leaves this object
		},
	}),
	'key.revoke': defineCommand({
		effect: 'local',
		params: paramsOf({}),
		run: ({ sql }) => {
			deleteKey(sql)
			return { revoked: true }
		},
	}),
}
