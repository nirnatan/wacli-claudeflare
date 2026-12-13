/** `column IN (values)` with one bound JSON parameter, since a Durable Object statement binds at most 100 values. */
export const inList = (column: string, values: readonly (string | number)[]): { sql: string; args: [string] } => ({
	sql: `${column} IN (SELECT value FROM json_each(?))`,
	args: [JSON.stringify(values)],
})
