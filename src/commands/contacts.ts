import { contactPage } from '../read/contacts'
import type { ContactsListResult } from '../read/types'
import { contactCursor } from '../store/ids'
import { cursor, limit, positionOf } from './params'
import { paramsOf } from './define'
import { defineRead } from './read'

export const contactCommands = {
	'contacts.list': defineRead({
		tool: 'contacts_list',
		description:
			"Lists the stored WhatsApp contacts, oldest stored first, 50 by default, each with its phone-number JID, LID, name, and `chat`, the id of the person's one-to-one chat or null.",
		params: paramsOf({ cursor, limit }),
		run: ({ sql }, params): ContactsListResult => contactPage(sql, positionOf(params.cursor, contactCursor.decode), params.limit),
	}),
}
