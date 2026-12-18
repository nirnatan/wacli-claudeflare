import { describe, expect, it } from 'vitest'
import { LOCAL_TIME_HASH, LOCAL_TIME_SCRIPT } from '../src/ui/local-time'
import { ui } from './ui-helpers'

describe('local time', () => {
	it('names the hash of the script the pages carry', async () => {
		const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(LOCAL_TIME_SCRIPT))
		expect(LOCAL_TIME_HASH).toBe(btoa(String.fromCharCode(...new Uint8Array(digest))))
	})

	it('puts the script on a page, which allows only that script', async () => {
		const res = await ui('/ui')
		expect(await res.text()).toContain(`<script>${LOCAL_TIME_SCRIPT}</script>`)
		expect(res.headers.get('content-security-policy')).toContain(`script-src 'sha256-${LOCAL_TIME_HASH}'`)
	})

	it('reads the datetime of each time element and writes it in the viewer\'s zone', () => {
		expect(LOCAL_TIME_SCRIPT).toContain("querySelectorAll('time[datetime]')")
		expect(LOCAL_TIME_SCRIPT).toContain('toLocaleString(undefined')
	})
})
