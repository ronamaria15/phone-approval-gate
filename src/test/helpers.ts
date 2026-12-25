import { ApprovalStore } from "../approvals.js";
import { openDatabase, sqliteFile } from "../db.js";
import { OWNER, testClock, type TestStore } from "./store-cases.js";

export { OWNER };

// A fresh in-memory store with an injectable clock.
export function fresh(): TestStore {
  const clock = testClock();
  const db = sqliteFile(openDatabase(":memory:", OWNER, "Owner"));
  return { db, store: new ApprovalStore(db, clock.now), clock };
}
