import { DatabaseSync } from "node:sqlite";
import type { GateDatabase } from "./database.js";
import { VERSION_3, VERSION_4, VERSION_5, VERSION_6 } from "./migrations.js";

export const SCHEMA_VERSION = 6;

// Opens the database and applies the schema once, tracked by user_version.
// Foreign keys are enforced; the audit log is protected by triggers.
export function openDatabase(path: string, ownerId: string, ownerName: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON;");

  const { user_version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  if (user_version < 1) {
    db.exec(`
      BEGIN;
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
        approver_id     TEXT REFERENCES users(id)
      );
      -- A decided request keeps its status forever.
      CREATE TRIGGER requests_decided_is_final
      BEFORE UPDATE OF status ON requests
      WHEN OLD.status <> 'pending' AND NEW.status <> OLD.status
      BEGIN
        SELECT RAISE(ABORT, 'decided request cannot change status');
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
      PRAGMA user_version = 1;
      COMMIT;
    `);
  }
  if (user_version < 2) {
    // ADR 0004: an approval is spent once. The trigger makes that permanent.
    db.exec(`
      BEGIN;
      ALTER TABLE requests ADD COLUMN consumed_at INTEGER;
      CREATE TRIGGER requests_consumed_once
      BEFORE UPDATE OF consumed_at ON requests
      WHEN OLD.consumed_at IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'approval already used');
      END;
      PRAGMA user_version = 2;
      COMMIT;
    `);
  }

  if (user_version < 3) db.exec(`BEGIN; ${VERSION_3} PRAGMA user_version = 3; COMMIT;`);
  if (user_version < 4) db.exec(`BEGIN; ${VERSION_4} PRAGMA user_version = 4; COMMIT;`);
  if (user_version < 5) db.exec(`BEGIN; ${VERSION_5} PRAGMA user_version = 5; COMMIT;`);
  if (user_version < 6) db.exec(`BEGIN; ${VERSION_6} PRAGMA user_version = 6; COMMIT;`);

  db.prepare("INSERT OR IGNORE INTO users (id, display_name, created_at) VALUES (?, ?, ?)")
    .run(ownerId, ownerName, Date.now());
  return db;
}

// Lets the store use a SQLite file. IMMEDIATE takes the write lock before the
// first read, so the server and the executor cannot both act on the same row.
export function sqliteFile(db: DatabaseSync): GateDatabase {
  return {
    all: <Row>(sql: string, ...params: (string | number | null)[]) => db.prepare(sql).all(...params) as Row[],
    transaction(work) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = work();
        db.exec("COMMIT");
        return result;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
}
