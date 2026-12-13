import { describe, expect, expectTypeOf, it } from 'vitest'
import { html, trusted } from '../src/ui/html'
import type { Markup } from '../src/ui/html'

describe('html template', () => {
	it('escapes every interpolated value and leaves the template text alone', () => {
		expect(html`<p title="${'"><b>'}">${`<script>alert('x')</script> & more`}</p>`.text).toBe(
			'<p title="&quot;&gt;&lt;b&gt;">&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt; &amp; more</p>',
		)
	})

	it('renders numbers, drops false, null and undefined, and joins arrays', () => {
		expect(html`${7}|${false}|${null}|${undefined}|${['<', html`<i>${'&'}</i>`]}`.text).toBe('7||||&lt;<i>&amp;</i>')
	})

	it('emits trusted markup as is, and only when marked', () => {
		expect(html`${trusted('<svg></svg>')}${'<svg></svg>'}`.text).toBe('<svg></svg>&lt;svg&gt;&lt;/svg&gt;')
	})
})

describe('Markup', () => {
	it('cannot be forged from a plain object, so text from input cannot pass as it', () => {
		expectTypeOf<{ text: string }>().not.toExtend<Markup>()
		expectTypeOf(trusted('<b>')).toExtend<Markup>()
	})
})
