/** A column to set, its new value (undefined: not given), and the stored value it replaces. */
export type ColumnChange = readonly [column: string, next: SqlStorageValue | undefined, current: SqlStorageValue]

/** `col = ?, …` for the columns whose new value differs from the stored one, or null when none does, so an unchanged write is no write. */
export const setClause = (changes: readonly ColumnChange[]): { sql: string; args: SqlStorageValue[] } | null => {
	const changed = changes.filter(([, next, current]) => next !== undefined && next !== current)
	if (changed.length === 0) return null
	return { sql: changed.map(([column]) => `${column} = ?`).join(', '), args: changed.map(([, next]) => next as SqlStorageValue) } // the filter dropped undefined
}

/** The row the first of `jids` belongs to, so the caller's order decides between two rows that both match. */
export const rowOfFirst = <Row>(jids: readonly string[], rows: readonly Row[], holds: (row: Row, jid: string) => boolean): Row | undefined => {
	for (const jid of jids) {
		const row = rows.find((r) => holds(r, jid))
		if (row) return row
	}
	return undefined
}
