export type ServiceMode = 'read-only' | 'read-send'

/** The one place a raw deploy setting becomes a mode. Anything that is not exactly "read-send" is read-only, so a typo cannot switch sending on. */
export const parseServiceMode = (raw: unknown): ServiceMode => (raw === 'read-send' ? 'read-send' : 'read-only')

export const SERVICE_MODE_LABEL: Record<ServiceMode, string> = { 'read-only': 'Read only', 'read-send': 'Read and send' }

export const SERVICE_MODE_MEANING: Record<ServiceMode, string> = {
	'read-only': 'This service receives and stores messages and answers queries. It sends nothing to WhatsApp.',
	'read-send': 'This service receives and stores messages, answers queries, and may also send on WhatsApp.',
}
