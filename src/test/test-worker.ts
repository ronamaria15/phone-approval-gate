import { ApprovalStore } from "../approvals.js";
import { runAttacks } from "../attack-check.js";
import { openDurableDatabase, type DurableStorage } from "../durable-db.js";
import { Gate as DeployedGate, type Env } from "../worker.js";
import { FACTS, OWNER, storeCases, testClock } from "./store-cases.js";

// Only for tests: never deploy this file. It runs the real Worker unchanged,
// and gives the Durable Object extra calls that seed and inspect it. The
// Worker never forwards these paths, so only a test holding the object can.
export { AttackCheck, default } from "../worker.js";

export class Gate extends DeployedGate {
  protected pushLimitMs = 1000;
  // Shorter than the real limits, but long enough for a busy test machine: the
  // stand-in for GitHub runs git for each answer.
  protected mergeTimes = { beforeSpendMs: 8000, callMs: 2000, pauseMs: 50 };
  // Work passed to waitUntil. The simulator lets other work finish too when the
  // caller is gone, so only this shows what Cloudflare was asked to keep.
  private kept: { done: boolean }[];

  constructor(private testState: ConstructorParameters<typeof DeployedGate>[0], env: Env) {
    const kept: { done: boolean }[] = [];
    super({
      storage: testState.storage,
      waitUntil: (work: Promise<unknown>) => {
        const entry = { done: false };
        kept.push(entry);
        testState.waitUntil(work.finally(() => { entry.done = true; }));
      },
    }, env);
    this.kept = kept;
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    // Empties the object, makes it what an older version left behind, and says
    // what is in it. The gate upgrades it when the simulator starts again.
    if (pathname === "/test/old") {
      const storage = this.testState.storage as DurableStorage & { deleteAll(): Promise<void> };
      await storage.deleteAll();
      storage.sql.exec(await request.text());
      const read = (sql: string) => storage.sql.exec(sql).toArray();
      const tables = read("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%' AND name NOT LIKE '%cf%'") as { name: string }[];
      return Response.json(Object.fromEntries(tables.map(({ name }) => [name, read(`SELECT * FROM ${name}`)])));
    }
    const db = openDurableDatabase(this.testState.storage, OWNER, "Owner");
    if (pathname === "/test/create") {
      return Response.json(new ApprovalStore(db).create(await request.json() as never, 60 * 60_000, FACTS));
    }
    // Spends an approval as the merge does, without a merge.
    if (pathname === "/test/spend") {
      const store = new ApprovalStore(db);
      const { id, hash } = store.get(await request.text())!;
      return Response.json(store.consume(id, hash));
    }
    if (pathname === "/test/sql") return Response.json(db.all(await request.text()));
    // The attacks of the attack check, on this object as a test has weakened it.
    if (pathname === "/test/attacks") {
      const target = openDurableDatabase(this.testState.storage, "attack-check", "Attack check");
      return Response.json(runAttacks(await request.text() === "no undo" ? { ...target, transaction: (work) => work() } : target));
    }
    if (pathname === "/test/kept") return Response.json(this.kept);
    if (pathname === "/test/case") {
      const name = await request.text();
      const clock = testClock();
      try {
        storeCases.get(name)!(() => ({ db, store: new ApprovalStore(db, clock.now), clock }));
        return new Response("passed");
      } catch (err) {
        return new Response((err as Error).stack, { status: 500 });
      }
    }
    if (pathname === "/test/broken-body") {
      // The caller's connection breaks after the first piece of the body.
      const { path, credential } = await request.json() as { path: string; credential: string };
      const body = new ReadableStream({
        start: (controller) => controller.enqueue(new TextEncoder().encode("{")),
        pull: (controller) => controller.error(new Error("connection lost")),
      }, { highWaterMark: 0 });
      return super.fetch(new Request(`https://gate.example${path}`, { method: "POST", headers: { Authorization: `Bearer ${credential}` }, body }));
    }
    return super.fetch(request);
  }
}
