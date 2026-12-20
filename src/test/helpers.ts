import { ApprovalStore } from "../approvals.js";
import { openDatabase } from "../db.js";

export const OWNER = "owner";

// A fresh in-memory store with an injectable clock.
export function fresh(start = 1_000_000) {
  let t = start;
  const clock = { now: () => t, advance: (ms: number) => (t += ms) };
  const db = openDatabase(":memory:", OWNER, "Owner");
  const store = new ApprovalStore(db, clock.now);
  return { db, store, clock };
}
