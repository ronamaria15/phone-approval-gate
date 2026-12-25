import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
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

// Forces garbage collection now. A short test would otherwise end before one
// happens, and hide a time limit that a collection can discard.
setFlagsFromString("--expose-gc");
export const collectGarbage = runInNewContext("gc") as () => void;
