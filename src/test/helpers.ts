import type { TestContext } from "node:test";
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

// A body that sends this many pieces of 4 KB, and then stays open until the
// test is over. A gate that waited for its end would never answer. It must not
// go on sending: the gate answers and closes the connection, and Node's fetch
// drops an answer it has not read yet if a write then fails ("write EPIPE").
export function unfinishedBody(t: TestContext, pieces: number): ReadableStream<Uint8Array> {
  let end = () => {};
  t.after(() => end());
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent++ < pieces) return controller.enqueue(new Uint8Array(4096).fill(32));
      return new Promise<void>((resolve) => { end = () => { controller.close(); resolve(); }; });
    },
  }, { highWaterMark: 0 });
}
