import * as v from 'valibot'
import { deleteKey, insertKey, keyCount, keyNamed, MAX_API_KEYS, MAX_KEY_NAME, newApiKey, rotateKeySecret, sha256Hex } from '../api-key'
import { isoTime } from '../read/time'
import { SessionError } from '../wa/errors'
import { CommandError, defineCommand, paramsOf } from './define'

const NO_HIDDEN = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u // control, format (bidi, zero-width) and line or paragraph separators: two names must not look the same

const name = v.pipe(
	v.string('name must be text'),
	v.trim(),
	v.minLength(1, 'name is required'),
	v.maxLength(MAX_KEY_NAME, `name must be at most ${MAX_KEY_NAME} characters`),
	v.regex(NO_HIDDEN, 'name must not hold control or invisible characters'),
)

const id = v.pipe(v.number('id must be a number'), v.integer('id must be a whole number'), v.minValue(1, 'id must be a key id'))

const issued = (key: string, row: { id: number; name: string; createdAt: number; send: boolean }) => ({ id: row.id, name: row.name, key, createdAt: isoTime(row.createdAt), send: row.send }) // the only time the key leaves this object

const unknownKey = (): never => {
	throw new CommandError('not_found', 'there is no such key: take the id from the keys listed on the account page')
}

/** The deployment's API keys, kept in the default account's database; only the pages run these ("Auth" in AGENTS.md). Each check and its write run with no await between them. */
export const keyCommands = {
	'key.create': defineCommand({
		effect: 'local',
		params: paramsOf({
			name,
			send: v.optional(v.boolean('send must be a boolean'), false), // the owner's choice, made here and kept until the key is rotated into another
		}),
		run: async ({ sql }, params) => {
			const key = newApiKey()
			const createdAt = Date.now()
			const hash = await sha256Hex(key)
			if (keyNamed(sql, params.name)) throw new SessionError('conflict', 'a key with that name already exists') // a resubmitted form lands here
			if (keyCount(sql) >= MAX_API_KEYS) throw new SessionError('conflict', `there are already ${MAX_API_KEYS} keys: revoke one first`)
			return issued(key, { id: insertKey(sql, { name: params.name, hash, createdAt, send: params.send }), name: params.name, createdAt, send: params.send })
		},
	}),
	'key.rotate': defineCommand({
		effect: 'local',
		params: paramsOf({ id }),
		run: async ({ sql }, params) => {
			const key = newApiKey()
			const hash = await sha256Hex(key)
			const row = rotateKeySecret(sql, params.id, hash, Date.now()) ?? unknownKey()
			return issued(key, row)
		},
	}),
	'key.revoke': defineCommand({
		effect: 'local',
		params: paramsOf({ id }),
		run: ({ sql }, params) => {
			if (!deleteKey(sql, params.id)) unknownKey()
			return { revoked: true }
		},
	}),
}
