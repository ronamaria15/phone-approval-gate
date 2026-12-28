import { after, test } from "node:test";
import assert from "node:assert/strict";
import { simulate } from "./simulator.js";
import { storeCases } from "./store-cases.js";

const { mf, callObject } = simulate("test");
after(() => mf.dispose());

for (const name of storeCases.keys()) {
  // Each case gets its own object, so it starts with an empty database.
  test(name, async () => {
    const res = await callObject("/test/case", name, name);
    assert.equal(await res.text(), "passed");
  });
}
