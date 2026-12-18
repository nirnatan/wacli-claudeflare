import type { CallToolResult } from '@modelcontextprotocol/server'
import type { MediaInline } from '../media/answer'

/** An image the object has already decrypted and written as base64, as a tool result: MCP image content the model sees, and a line that says what it is. The gateway only places the string. */
export const mediaResult = ({ kind, mime, name, size, data }: MediaInline): CallToolResult => ({
	content: [
		{ type: 'text', text: JSON.stringify({ kind, mime, name, size }) },
		{ type: 'image', data, mimeType: mime },
	],
})
