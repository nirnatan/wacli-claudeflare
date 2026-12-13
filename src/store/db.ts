import { classifySqlError } from './errors'

export type SqlBinding = string | number | null | ArrayBuffer | Uint8Array
type Raw = Record<string, SqlStorageValue>

/** `column IN (values)` with one bound JSON parameter, since a Durable Object statement binds at most 100 values. */
export const inList = (column: string, values: readonly (string | number)[]): { sql: string; args: SqlBinding[] } => ({
	sql: `${column} IN (SELECT value FROM json_each(?))`,
	args: [JSON.stringify(values)],
})

/** Typed accessors over one result row; the only place SQL values are narrowed. */
export class Row {
	constructor(private readonly raw: Raw) {}

	private value(column: string): SqlStorageValue {
		const v = this.raw[column]
		if (v === undefined) throw new Error(`column ${column} missing from result`)
		return v
	}

	string(column: string): string {
		const v = this.value(column)
		if (v === null) return ''
		if (typeof v === 'string') return v
		if (typeof v === 'number') return String(v)
		return new TextDecoder().decode(v)
	}

	nullableString(column: string): string | null {
		return this.value(column) === null ? null : this.string(column)
	}

	int(column: string): number {
		const v = this.value(column)
		if (v === null) return 0
		if (typeof v === 'number') return v
		if (typeof v === 'string') return Number.parseInt(v, 10) || 0
		throw new Error(`column ${column} is a blob, not an integer`)
	}

	nullableInt(column: string): number | null {
		return this.value(column) === null ? null : this.int(column)
	}

	bool(column: string): boolean {
		return this.int(column) !== 0
	}

	bytes(column: string): Uint8Array | null {
		const v = this.value(column)
		if (v === null) return null
		if (typeof v === 'string') return new TextEncoder().encode(v)
		if (typeof v === 'number') throw new Error(`column ${column} is a number, not bytes`)
		return new Uint8Array(v)
	}
}

/** The handle every store function takes. Nothing else touches SQL. */
export class StoreDb {
	constructor(
		private readonly storage: DurableObjectStorage,
		/** Injected so tests can pin wacli's clock. */
		readonly now: () => Date = () => new Date(),
	) {}

	nowUnix(): number {
		return Math.floor(this.now().getTime() / 1000)
	}

	private exec(sql: string, bindings: readonly SqlBinding[]): Raw[] {
		try {
			return this.storage.sql.exec<Raw>(sql, ...bindings).toArray()
		} catch (e) {
			throw classifySqlError(e)
		}
	}

	query<T>(sql: string, bindings: readonly SqlBinding[], map: (row: Row) => T): T[] {
		return this.exec(sql, bindings).map((raw) => map(new Row(raw)))
	}

	queryOne<T>(sql: string, bindings: readonly SqlBinding[], map: (row: Row) => T): T | undefined {
		return this.query(sql, bindings, map)[0]
	}

	/** Runs a statement and returns how many rows it changed, as Go's RowsAffected does. */
	run(sql: string, ...bindings: readonly SqlBinding[]): number {
		this.exec(sql, bindings)
		return this.queryOne('SELECT changes() AS n', [], (r) => r.int('n')) ?? 0
	}

	transaction<T>(fn: () => T): T {
		return this.storage.transactionSync(fn)
	}
}
