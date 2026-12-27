import type { GateDatabase } from "./database.js";
import { VERSION_3, VERSION_4, VERSION_5, VERSION_6 } from "./migrations.js";

// The part of Cloudflare's Durable Object storage that the gate uses.
export interface DurableStorage {
  sql: { exec(sql: string, ...params: (string | number | null)[]): { toArray(): unknown[] } };
  transactionSync<T>(work: () => T): T;
}

// A Durable Object always starts empty, so its first migration creates the
// version 2 schema in one step. Cloudflare refuses BEGIN and PRAGMA
// user_version, so the migrations in db.ts cannot run here (ADR 0005). A test
// compares the two schemas, so they cannot drift apart.
const FIRST_MIGRATION = `
  CREATE TABLE users (
    id           TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    created_at   INTEGER NOT NULL
  );
  CREATE TABLE requests (
    id              TEXT PRIMARY KEY,
    action_type     TEXT NOT NULL,
    target          TEXT NOT NULL,
    params_json     TEXT NOT NULL,
    summary         TEXT NOT NULL,
    hash            TEXT NOT NULL,
    idempotency_key TEXT UNIQUE,
    status          TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied')),
    created_at      INTEGER NOT NULL,
    expires_at      INTEGER NOT NULL,
    decided_at      INTEGER,
    decided_via     TEXT,
    approver_id     TEXT REFERENCES users(id),
    consumed_at     INTEGER
  );
  -- A decided request keeps its status forever.
  CREATE TRIGGER requests_decided_is_final
  BEFORE UPDATE OF status ON requests
  WHEN OLD.status <> 'pending' AND NEW.status <> OLD.status
  BEGIN
    SELECT RAISE(ABORT, 'decided request cannot change status');
  END;
  -- An approval is spent once (ADR 0004).
  CREATE TRIGGER requests_consumed_once
  BEFORE UPDATE OF consumed_at ON requests
  WHEN OLD.consumed_at IS NOT NULL
  BEGIN
    SELECT RAISE(ABORT, 'approval already used');
  END;
  CREATE TABLE events (
    seq         INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id  TEXT NOT NULL REFERENCES requests(id),
    actor_id    TEXT REFERENCES users(id),
    event       TEXT NOT NULL,
    detail_json TEXT,
    at          INTEGER NOT NULL
  );
  -- The audit log is append-only.
  CREATE TRIGGER events_no_update BEFORE UPDATE ON events
  BEGIN
    SELECT RAISE(ABORT, 'audit log is append-only');
  END;
  CREATE TRIGGER events_no_delete BEFORE DELETE ON events
  BEGIN
    SELECT RAISE(ABORT, 'audit log is append-only');
  END;
  INSERT INTO schema_version (version) VALUES (2);
`;

// Applies the schema once, tracked by the schema_version table. Foreign keys
// are always on in a Durable Object.
export function openDurableDatabase(storage: DurableStorage, ownerId: string, ownerName: string): GateDatabase {
  const db: GateDatabase = {
    all: <Row>(sql: string, ...params: (string | number | null)[]) => storage.sql.exec(sql, ...params).toArray() as Row[],
    transaction: (work) => storage.transactionSync(work),
  };
  db.transaction(() => {
    db.all("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
    if (db.all("SELECT version FROM schema_version").length === 0) storage.sql.exec(FIRST_MIGRATION);
    const [{ version }] = db.all<{ version: number }>("SELECT version FROM schema_version");
    if (version < 3) {
      storage.sql.exec(VERSION_3);
      db.all("UPDATE schema_version SET version = 3");
    }
    if (version < 4) {
      storage.sql.exec(VERSION_4);
      db.all("UPDATE schema_version SET version = 4");
    }
    if (version < 5) {
      storage.sql.exec(VERSION_5);
      db.all("UPDATE schema_version SET version = 5");
    }
    if (version < 6) {
      storage.sql.exec(VERSION_6);
      db.all("UPDATE schema_version SET version = 6");
    }
    db.all("INSERT OR IGNORE INTO users (id, display_name, created_at) VALUES (?, ?, ?)", ownerId, ownerName, Date.now());
  });
  return db;
}
