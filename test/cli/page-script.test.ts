import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { PAGE_SCRIPT } from '../../src/ui/page-script'

/** The script as a browser in `zone` runs it, over the two kinds of element it fills. */
function run(zone: string | undefined) {
	const hidden = { value: 'UTC' }
	const labels = [{ textContent: 'UTC' }, { textContent: 'UTC' }]
	const found: Record<string, unknown[]> = { 'input[data-zone]': [hidden], '[data-zone-label]': labels }
	runInNewContext(PAGE_SCRIPT, {
		document: { querySelectorAll: (selector: string) => found[selector] ?? [] },
		Intl: { DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: zone }) }) },
	})
	return [hidden.value, ...labels.map((label) => label.textContent)]
}

describe('the page script and the time zone', () => {
	it('puts the browser\'s zone in the field it submits and in every label, together', () => {
		expect(run('Asia/Kolkata')).toEqual(['Asia/Kolkata', 'Asia/Kolkata', 'Asia/Kolkata'])
	})

	it('leaves both as the server wrote them when the browser names no zone', () => {
		expect(run(undefined)).toEqual(['UTC', 'UTC', 'UTC'])
	})
})
