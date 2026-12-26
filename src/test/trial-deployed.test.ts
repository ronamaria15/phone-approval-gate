import { test } from "node:test";
import assert from "node:assert/strict";
import { CONFIG, simulate } from "./simulator.js";

// In a file of its own, because it takes 35 seconds and the files run side by
// side. It checks the real times, in the exact file that will be deployed.
test("the alert goes out 20 seconds later with no page open, and the answer is still there after an idle time", async (t) => {
  const OWNER_CREDENTIAL = "o".repeat(32);
  const pushes: number[] = [];
  const { mf } = simulate("deployed", {
    bindings: { ...CONFIG, OWNER_CREDENTIAL },
    outbound: async () => { pushes.push(Date.now()); return new Response(null, { status: 201 }); },
  });
  t.after(() => mf.dispose());
  const call = async (path: string, body?: string) => {
    const res = await mf.dispatchFetch(`https://gate.example${path}`, { method: "POST", headers: { Authorization: `Bearer ${OWNER_CREDENTIAL}` }, body });
    return { status: res.status, text: await res.text() };
  };
  const began = Date.now();
  const sent = await call("/trial/send", JSON.stringify({ endpoint: "https://fcm.googleapis.com/x", token: "a.b.c", key: "k" }));
  assert.equal(sent.status, 202, sent.text);
  // Nobody asks anything now, as when the phone sleeps. An object with nothing
  // left to do is removed from memory after 10 idle seconds.
  await new Promise((resolve) => setTimeout(resolve, 35_000));
  assert.equal(pushes.length, 1);
  assert.ok(pushes[0] - began >= 19_900 && pushes[0] - began < 25_000, `${pushes[0] - began} ms`);
  assert.match((await call("/trial/result")).text, /accepted the alert \(status 201\)/);
});
