// Schema changes from version 3 on. durable-db.ts runs each one that is missing,
// in a transaction, and saves the new version number. Never edit one that has
// shipped, not even a comment in it: upgrade.test.ts compares every letter.

// ADR 0006: refusals that belong to no request. One row per day, place, and
// reason, so a stranger can raise a number but cannot fill the database.
export const VERSION_3 = `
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
`;

// ADR 0007: finds what was already refused for one request, without reading
// the rest of the log. Checks are not in it, so they cost nothing extra.
export const VERSION_4 = `
  CREATE INDEX events_refused ON events (request_id, event, detail_json, at)
  WHERE event IN ('refused', 'rejected');
`;

// ADR 0011: every phone the owner has set up, and the gate's own push key. Both
// are only added to. The newest setup is the only one that can be active, and
// "seal" shows that the gate made the row, with the secrets it has now.
export const VERSION_5 = `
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
`;

// ADR 0014: finds what the log says about one merge without reading the rest
// of it, and allows one entry of each kind for a request.
export const VERSION_6 = `
  CREATE UNIQUE INDEX events_merge ON events (request_id, event)
  WHERE event IN ('merge_ready', 'merge_ended');
`;
