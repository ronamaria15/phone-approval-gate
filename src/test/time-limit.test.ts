import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { withTimeLimit } from "../time-limit.js";
import { collectGarbage } from "./helpers.js";

// The limit on every call to Google and GitHub, and on the health check.
async function serve(t: { after(fn: () => void): void }, answer: (res: ServerResponse) => void) {
  const server = createServer((_, res) => answer(res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return (limitMs: number, cancels = true) => withTimeLimit(limitMs, async (signal) =>
    (await fetch(address, { signal: cancels ? signal : undefined })).text());
}
const late = { name: "TimeoutError" };

test("an answer in time is passed on, and so is an error", async (t) => {
  const ask = await serve(t, (res) => res.end("yes"));
  assert.equal(await ask(5_000), "yes");
  await assert.rejects(withTimeLimit(5_000, async () => { throw new TypeError("offline"); }), { name: "TypeError", message: "offline" });
});

test("a server that never answers, or never finishes, runs into the limit", async (t) => {
  let partial = false;
  const ask = await serve(t, (res) => { if (partial) { res.writeHead(200); res.write("{"); } });
  await assert.rejects(ask(100), late);
  partial = true;
  await assert.rejects(ask(100), late);
});

test("a valid answer that finishes after the limit does not count", async (t) => {
  // The server starts its answer at once, but sends the valid part too late.
  let finished = Promise.resolve();
  const ask = await serve(t, (res) => {
    res.writeHead(200);
    res.write(" ");
    const collecting = setInterval(collectGarbage, 50);
    finished = new Promise((resolve) => setTimeout(() => {
      clearInterval(collecting);
      res.end("yes");
      resolve();
    }, 1_000));
  });
  // The second fetch ignores being cancelled, so the limit must hold without it.
  for (const cancels of [true, false]) {
    const began = performance.now();
    await assert.rejects(ask(300, cancels), late);
    assert.ok(performance.now() - began < 900, "it stopped waiting before the late answer");
    await finished;
  }
});
