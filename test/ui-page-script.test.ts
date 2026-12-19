import { describe, expect, it } from 'vitest'
import { PAGE_SCRIPT_HASH, PAGE_SCRIPT } from '../src/ui/page-script'
import { ui } from './ui-helpers'

describe('local time', () => {
	it('names the hash of the script the pages carry', async () => {
		const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(PAGE_SCRIPT))
		expect(PAGE_SCRIPT_HASH).toBe(btoa(String.fromCharCode(...new Uint8Array(digest))))
	})

	it('puts the script on a page, which allows only that script', async () => {
		const res = await ui('/ui')
		expect(await res.text()).toContain(`<script>${PAGE_SCRIPT}</script>`)
		expect(res.headers.get('content-security-policy')).toContain(`script-src 'sha256-${PAGE_SCRIPT_HASH}'`)
	})

	it('reads the datetime of each time element and writes it in the viewer\'s zone', () => {
		expect(PAGE_SCRIPT).toContain("querySelectorAll('time[datetime]')")
		expect(PAGE_SCRIPT).toContain('toLocaleString(undefined')
	})

	it('makes each copy button copy the element it names', () => {
		expect(PAGE_SCRIPT).toContain("querySelectorAll('button[data-copy]')")
		expect(PAGE_SCRIPT).toContain('navigator.clipboard.writeText')
	})
})
