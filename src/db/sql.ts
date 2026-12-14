/** `column IN (values)` with one bound JSON parameter, since a Durable Object statement binds at most 100 values. */
export const inList = (column: string, values: readonly (string | number)[]): { sql: string; args: [string] } => ({
	sql: `${column} IN (SELECT value FROM json_each(?))`,
	args: [JSON.stringify(values)],
})

export type SqlRow = Record<string, SqlStorageValue>

/** Rows a Durable Object bills for: what its cursors counted, plus an allowance for FTS5's shadow rows, which no cursor counts. */
export interface RowCounts {
	read: number
	written: number
	ftsAllowance: number
}

/** Each FTS5 write adds shadow rows (data, idx, docsize) that `cursor.rowsWritten` does not count; PR 7a compares the dashboard with this guess. */
export const FTS_ALLOWANCE = 2

/** The one caller of `storage.sql.exec` (test/sql-guard.test.ts), so every row the account reads or writes is counted. */
export class Sql {
	readonly #storage: DurableObjectStorage
	#read = 0
	#written = 0
	#ftsAllowance = 0

	constructor(storage: DurableObjectStorage) {
		this.#storage = storage
	}

	get counts(): RowCounts {
		return { read: this.#read, written: this.#written, ftsAllowance: this.#ftsAllowance }
	}

	/** Runs the statement to the end, which is when its cursor knows how many rows it touched. */
	all<T extends SqlRow = SqlRow>(query: string, ...bindings: SqlStorageValue[]): T[] {
		const cursor = this.#storage.sql.exec<T>(query, ...bindings)
		const rows = cursor.toArray()
		this.#read += cursor.rowsRead
		this.#written += cursor.rowsWritten
		return rows
	}

	/** Hands over the rows one at a time: a caller that stops early has read, and is charged for, only the rows it took. */
	*each<T extends SqlRow = SqlRow>(query: string, ...bindings: SqlStorageValue[]): Generator<T, void, undefined> {
		const cursor = this.#storage.sql.exec<T>(query, ...bindings)
		try {
			yield* cursor
		} finally {
			this.#read += cursor.rowsRead
			this.#written += cursor.rowsWritten
		}
	}

	/** For a statement whose rows nobody reads; returns the rows it wrote. */
	run(query: string, ...bindings: SqlStorageValue[]): number {
		const before = this.#written
		this.all(query, ...bindings)
		return this.#written - before
	}

	/** A write to an FTS5 table, charged the shadow-row allowance for each index entry it wrote (a bulk `INSERT … SELECT` writes many). */
	fts(query: string, ...bindings: SqlStorageValue[]): void {
		this.#ftsAllowance += FTS_ALLOWANCE * this.run(query, ...bindings)
	}

	transaction<T>(body: () => T): T {
		return this.#storage.transactionSync(body)
	}

	/** The alarm has no cursor, so each change is charged one row, as PLAN.md ("The daily write budget") counts it. */
	getAlarm(): Promise<number | null> {
		return this.#storage.getAlarm()
	}

	async setAlarm(at: number): Promise<void> {
		await this.#storage.setAlarm(at)
		this.#written += 1
	}

	async deleteAlarm(): Promise<void> {
		await this.#storage.deleteAlarm()
		this.#written += 1
	}

	get databaseSize(): number {
		return this.#storage.sql.databaseSize
	}
}
