// The SQL that each version ran on a Durable Object, exactly as it shipped. Each
// was copied from the merge commit on main that is named beside it. A live
// database has run this text, so never update a copy, and never import it from
// today's code: upgrade.test.ts compares the two. A new version's copy is added in
// the same PR as its migration, and never changed after it ships.
export const SHIPPED: Record<number, string> = {
  // 382cce1. A Durable Object began at version 2 (ADR 0005)
  2: `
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
`,

  // 3d452c7
  3: `
  CREATE TABLE refusals (
    day      TEXT NOT NULL,
    place    TEXT NOT NULL,
    reason   TEXT NOT NULL,
    count    INTEGER NOT NULL,
    first_at INTEGER NOT NULL,
    last_at  INTEGER NOT NULL,
    PRIMARY KEY (day, place, reason)
  ) WITHOUT ROWID;
  CREATE TRIGGER refusals_only_go_up BEFORE UPDATE ON refusals
  WHEN NEW.count <> OLD.count + 1 OR NEW.last_at < OLD.last_at OR NEW.first_at <> OLD.first_at
    OR NEW.day <> OLD.day OR NEW.place <> OLD.place OR NEW.reason <> OLD.reason
  BEGIN
    SELECT RAISE(ABORT, 'refusal counts only go up');
  END;
  -- INSERT OR REPLACE swaps a row without firing the other two triggers. This
  -- one also runs for the gate's own INSERT ... ON CONFLICT, so it allows only
  -- the next count.
  CREATE TRIGGER refusals_never_replaced BEFORE INSERT ON refusals
  WHEN NEW.count IS NOT 1 + (SELECT COALESCE(MAX(count), 0) FROM refusals
      WHERE day = NEW.day AND place = NEW.place AND reason = NEW.reason)
    OR EXISTS (SELECT 1 FROM refusals WHERE day = NEW.day AND place = NEW.place AND reason = NEW.reason
      AND (first_at IS NOT NEW.first_at OR last_at > NEW.last_at))
  BEGIN
    SELECT RAISE(ABORT, 'refusal counts only go up');
  END;
  CREATE TRIGGER refusals_never_deleted BEFORE DELETE ON refusals
  BEGIN
    SELECT RAISE(ABORT, 'refusal counts cannot be deleted');
  END;
`,

  // c95ae93
  4: `
  CREATE INDEX events_refused ON events (request_id, event, detail_json, at)
  WHERE event IN ('refused', 'rejected');
`,

  // b4ffedb
  5: `
  CREATE TABLE phone_setups (
    number     INTEGER PRIMARY KEY,
    id         TEXT NOT NULL UNIQUE,
    endpoint   TEXT NOT NULL,
    p256dh     TEXT NOT NULL,
    auth       TEXT NOT NULL,
    seal       TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  -- INSERT OR REPLACE swaps a row without firing the other two triggers. This
  -- one allows only the next number, with an id that was never used.
  CREATE TRIGGER phone_setups_only_added BEFORE INSERT ON phone_setups
  WHEN NEW.number IS NOT 1 + (SELECT COALESCE(MAX(number), 0) FROM phone_setups)
    OR EXISTS (SELECT 1 FROM phone_setups WHERE id = NEW.id)
  BEGIN
    SELECT RAISE(ABORT, 'phone setups are only added to');
  END;
  CREATE TRIGGER phone_setups_never_changed BEFORE UPDATE ON phone_setups
  BEGIN
    SELECT RAISE(ABORT, 'phone setups are only added to');
  END;
  CREATE TRIGGER phone_setups_never_deleted BEFORE DELETE ON phone_setups
  BEGIN
    SELECT RAISE(ABORT, 'phone setups are only added to');
  END;
  CREATE TABLE push_key (
    public_key  TEXT NOT NULL,
    private_key TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );
  CREATE TRIGGER push_key_made_once BEFORE INSERT ON push_key
  WHEN EXISTS (SELECT 1 FROM push_key)
  BEGIN
    SELECT RAISE(ABORT, 'the push key is made once');
  END;
  CREATE TRIGGER push_key_never_changed BEFORE UPDATE ON push_key
  BEGIN
    SELECT RAISE(ABORT, 'the push key is made once');
  END;
  CREATE TRIGGER push_key_never_deleted BEFORE DELETE ON push_key
  BEGIN
    SELECT RAISE(ABORT, 'the push key is made once');
  END;
`,

  // a0e4841
  6: `
  CREATE UNIQUE INDEX events_merge ON events (request_id, event)
  WHERE event IN ('merge_ready', 'merge_ended');
`,
};
