// The store talks to this, not to one kind of database, so the same rules run
// on a SQLite file and inside a Cloudflare Durable Object (ADR 0005).
export interface GateDatabase {
  // Runs one statement and returns its rows.
  all<Row>(sql: string, ...params: (string | number | null)[]): Row[];
  // All changes inside happen, or none do. The callback must not be async,
  // and transactions must not be nested.
  transaction<T>(work: () => T): T;
}
