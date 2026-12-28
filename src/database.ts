// The store talks to this small interface, not to Cloudflare directly, so the
// rules could move to another host. durable-db.ts has the only adapter (ADR 0018).
export interface GateDatabase {
  // Runs one statement and returns its rows.
  all<Row>(sql: string, ...params: (string | number | null)[]): Row[];
  // All changes inside happen, or none do. The callback must not be async,
  // and transactions must not be nested.
  transaction<T>(work: () => T): T;
}
