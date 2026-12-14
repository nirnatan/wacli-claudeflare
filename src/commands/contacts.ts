import * as v from 'valibot'
import { contactPage } from '../read/contacts'
import type { ContactsListResult } from '../read/types'
import { contactCursor } from '../store/ids'
import { defineCommand } from './define'
import { cursor, limit, positionOf } from './params'

export const contactCommands = {
	'contacts.list': defineCommand({
		effect: 'read',
		params: v.object({ cursor, limit }),
		run: ({ sql, sync }, params): ContactsListResult => ({ ...contactPage(sql, positionOf(params.cursor, (text) => contactCursor.decode(text)), params.limit), syncedAt: sync.status().lastSuccessAt }),
	}),
}
