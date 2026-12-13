/** Where Go returns sql.ErrNoRows. The message is Go's, so differential tests can compare it. */
export class NoRowsError extends Error {
	constructor() {
		super('sql: no rows in result set')
		this.name = 'NoRowsError'
	}
}

export const isNoRows = (e: unknown): e is NoRowsError => e instanceof NoRowsError
