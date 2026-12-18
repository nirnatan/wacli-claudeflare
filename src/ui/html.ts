const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

/** Markup that is already safe to emit as is. Only this module can make one. */
class Markup {
	readonly #text: string
	constructor(text: string) {
		this.#text = text
	}
	get text(): string {
		return this.#text
	}
}
export type { Markup }

/** The only way to put unescaped text on a page; use it for markup this code generated, never for input. */
export const trusted = (text: string): Markup => new Markup(text)

export type Hole = string | number | Markup | false | null | undefined | Hole[] // false, null and undefined render nothing, so `cond && html`...`` works

const render = (hole: Hole): string => {
	if (hole instanceof Markup) return hole.text
	if (Array.isArray(hole)) return hole.map(render).join('')
	if (hole === false || hole === null || hole === undefined) return ''
	return String(hole).replace(/[&<>"']/g, (char) => ESCAPES[char] as string)
}

/** Tagged template that escapes every interpolated value unless it is Markup. */
export function html(strings: TemplateStringsArray, ...holes: Hole[]): Markup {
	return new Markup(strings.reduce((out, chunk, i) => out + chunk + (i < holes.length ? render(holes[i]) : ''), ''))
}
