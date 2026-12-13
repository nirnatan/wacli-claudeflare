/** A function that returns several non-error values, as Go methods can, wraps them in order. */
export class Returns {
	readonly values: readonly unknown[]
	constructor(...values: unknown[]) {
		this.values = values
	}
}
