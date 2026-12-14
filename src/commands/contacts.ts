import * as v from 'valibot'
import { contactPage } from '../read/contacts'
import type { ContactsListResult } from '../read/types'
import { contactCursor } from '../store/ids'
import { cursor, limit, positionOf } from './params'
import { defineRead } from './read'

export const contactCommands = {
	'contacts.list': defineRead({
		params: v.object({ cursor, limit }),
		run: ({ sql }, params): ContactsListResult => contactPage(sql, positionOf(params.cursor, contactCursor.decode), params.limit),
	}),
}
