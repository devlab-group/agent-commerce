import Database from 'better-sqlite3';

/** Add `purchase_key: null` to each payment attempt to match a v8 migration */
export function withPurchaseKeys(tables: Record<string, unknown[]>): Record<string, unknown[]> {
  const attempts = (tables['payment_attempts'] ?? []) as Record<string, unknown>[];
  return {
    ...tables,
    payment_attempts: attempts.map((attempt) => ({ ...attempt, purchase_key: null })),
  };
}

/** Snapshots table rows in a test database for comparison */
export function dumpTables(path: string): Record<string, unknown[]> {
  const db = new Database(path, { readonly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as { name: string }[];
    return Object.fromEntries(
      tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]),
    );
  } finally {
    db.close();
  }
}
