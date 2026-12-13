/** Where Go returns sql.ErrNoRows. The message is Go's, so differential tests can compare it. */
export class NoRowsError extends Error {
	constructor() {
		super('sql: no rows in result set')
		this.name = 'NoRowsError'
	}
}

export const isNoRows = (e: unknown): e is NoRowsError => e instanceof NoRowsError

/** A violated SQLite constraint. The message is the driver text Go reports, without Durable Object's ": SQLITE_..." suffix. */
export class ConstraintError extends Error {
	constructor(
		message: string,
		/** The extended code without its SQLITE_CONSTRAINT_ prefix, such as FOREIGNKEY, PRIMARYKEY, UNIQUE, NOTNULL or CHECK. */
		readonly kind: string,
	) {
		super(message)
		this.name = 'ConstraintError'
	}
}

const CONSTRAINT_SUFFIX = /^(.*): SQLITE_CONSTRAINT \(extended: SQLITE_CONSTRAINT_(\w+)\)$/s

/** Turns Durable Object's constraint failures into ConstraintError; any other error is returned unchanged. */
export function classifySqlError(e: unknown): unknown {
	if (!(e instanceof Error)) return e
	const match = CONSTRAINT_SUFFIX.exec(e.message)
	if (match === null) return e
	return new ConstraintError(match[1] ?? e.message, match[2] ?? '')
}
