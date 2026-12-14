import * as v from 'valibot'

/** A flag that arrives as a query parameter, where every value is text, or as JSON, where it is a boolean. */
export const flag = (message: string) =>
	v.optional(
		v.union([v.boolean(), v.pipe(v.picklist(['true', 'false']), v.transform((text) => text === 'true'))], message),
		false,
	)
