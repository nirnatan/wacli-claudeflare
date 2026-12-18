import * as v from 'valibot'
import { deleteKey, insertKey, keyCount, keyNamed, MAX_API_KEYS, MAX_KEY_NAME, newApiKey, rotateKeySecret, setKeySend, sendModeOf, sha256Hex } from '../api-key'
import { canSendTo, isChatJid, listChat, unlistChat } from '../send-policy'
import { SEND_MODES } from '../scopes'
import type { SendMode } from '../scopes'
import { getChat } from '../store/chats'
import { chatIdOf, notFound } from './params'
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

const issued = (key: string, row: { id: number; name: string; createdAt: number; send: SendMode }) => ({ id: row.id, name: row.name, key, createdAt: isoTime(row.createdAt), send: row.send }) // the only time the key leaves this object

const sendMode = v.picklist(SEND_MODES, `send must be one of ${SEND_MODES.join(', ')}`)

const unknownKey = (): never => {
	throw new CommandError('not_found', 'there is no such key: take the id from the keys listed on the account page')
}

/** The deployment's API keys, kept in the default account's database; only the pages run these ("Auth" in AGENTS.md). Each check and its write run with no await between them. */
export const keyCommands = {
	'key.create': defineCommand({
		effect: 'local',
		params: paramsOf({
			name,
			send: v.optional(sendMode, 'none'), // the owner's choice, made here: no sending, only the chats listed for the key, or any chat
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
	'key.send': defineCommand({ // the owner's own setting, changed on the pages with a confirm box; a key that can no longer send loses its list
		effect: 'local',
		params: paramsOf({ id, send: sendMode }),
		run: ({ sql }, params) => {
			if (!setKeySend(sql, params.id, params.send)) unknownKey()
			return { id: params.id, send: params.send }
		},
	}),
	'key.chat.add': defineCommand({ // takes the chat's id and its JID, as a send does, and keeps the JIDs: a chat id can be reused, and the list must not follow it
		effect: 'local',
		params: paramsOf({ id, chat: v.string('chat must be text'), jid: v.string('jid must be text') }),
		run: ({ sql }, params) => {
			const mode = sendModeOf(sql, params.id) ?? unknownKey()
			if (mode !== 'listed') throw new CommandError('params', 'only a key that sends to listed chats has a list')
			const chat = getChat(sql, chatIdOf(params.chat)) ?? notFound('chat')
			if (!isChatJid(chat, params.jid)) throw new CommandError('params', 'the chat id and the jid do not belong to the same chat; open the account page again and pick the chat from the list')
			if (!canSendTo(chat.jid)) throw new CommandError('params', 'only a person or a group can be on the list')
			return { listed: listChat(sql, params.id, chat) }
		},
	}),
	'key.chat.remove': defineCommand({
		effect: 'local',
		params: paramsOf({ id, row: id }),
		run: ({ sql }, params) => {
			if (!unlistChat(sql, params.id, params.row)) throw new CommandError('not_found', 'there is no such chat on that key\'s list')
			return { removed: true }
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
