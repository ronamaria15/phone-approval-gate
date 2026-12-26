// Schema changes from version 3 on. Each is written once, without BEGIN or a
// version number, because each database adds those in its own way (ADR 0005).
// Never edit one that has shipped.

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
