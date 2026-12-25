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
  CREATE TRIGGER refusals_never_deleted BEFORE DELETE ON refusals
  BEGIN
    SELECT RAISE(ABORT, 'refusal counts cannot be deleted');
  END;
`;
