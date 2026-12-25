import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { PAGE_SCRIPT } from '../../src/ui/page-script'

/** The script as a browser in `zone` runs it at `now`, over the quiet-hours form as the server wrote it. */
function run(zone: string | undefined, { stored = 'UTC', times = ['', ''], now = '2027-01-10T12:00:00Z' } = {}) {
	const inputs = times.map((value) => ({ value }))
	const hidden = { value: stored, form: { querySelectorAll: () => inputs } }
	const labels = [{ textContent: stored }, { textContent: stored }]
	const found: Record<string, unknown[]> = { 'input[data-zone]': [hidden], '[data-zone-label]': labels }
	function DateTimeFormat(locale?: string, options?: Intl.DateTimeFormatOptions) {
		return locale === undefined ? { resolvedOptions: () => ({ timeZone: zone }) } : new Intl.DateTimeFormat(locale, options)
	}
	runInNewContext(PAGE_SCRIPT, {
		document: { querySelectorAll: (selector: string) => found[selector] ?? [] },
		Intl: { DateTimeFormat },
		Date: { now: () => Date.parse(now), UTC: Date.UTC },
	})
	return { zones: [hidden.value, ...labels.map((label) => label.textContent)], times: inputs.map((input) => input.value) }
}

describe('the page script and the time zone', () => {
	it('puts the browser\'s zone in the field it submits and in every label, together', () => {
		expect(run('Asia/Kolkata').zones).toEqual(['Asia/Kolkata', 'Asia/Kolkata', 'Asia/Kolkata'])
	})

	it('leaves the zone and the times as the server wrote them when the browser names no zone', () => {
		expect(run(undefined, { times: ['23:00', '07:00'] })).toEqual({ zones: ['UTC', 'UTC', 'UTC'], times: ['23:00', '07:00'] })
	})

	it.each([
		['into a half-hour zone, over midnight', 'UTC', 'Asia/Kolkata', ['23:00', '07:00'], ['04:30', '12:30'], '2027-01-10T12:00:00Z'],
		['back over midnight', 'Asia/Kolkata', 'UTC', ['04:30', '00:10'], ['23:00', '18:40'], '2027-01-10T12:00:00Z'],
		['with today\'s offsets in winter', 'Asia/Jerusalem', 'Europe/London', ['23:00', '07:00'], ['21:00', '05:00'], '2027-01-10T12:00:00Z'],
		['with today\'s offsets between the two clock changes', 'America/New_York', 'Europe/London', ['23:00', '07:00'], ['03:00', '11:00'], '2027-03-20T12:00:00Z'],
		['not at all in the stored zone', 'Asia/Jerusalem', 'Asia/Jerusalem', ['23:00', '07:05'], ['23:00', '07:05'], '2027-01-10T12:00:00Z'],
		['but leaves empty fields empty', 'UTC', 'Asia/Kolkata', ['', ''], ['', ''], '2027-01-10T12:00:00Z'],
	])('moves the filled times %s', (_what, stored, zone, times, moved, now) => {
		expect(run(zone, { stored, times, now }).times).toEqual(moved)
	})
})
