import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Action } from "../approvals.js";
import { buildNtfyMessage, NtfyNotifier, type NtfyConfig } from "../notify.js";
import { collectGarbage, fresh } from "./helpers.js";

const cfg: NtfyConfig = {
  server: "https://ntfy.example",
  topic: "topic-xyz",
  publicBaseUrl: "https://gate.example",
  secret: "n".repeat(32),
};
const action: Action = { type: "merge_pr", target: "o/r#14", params: {}, summary: "Merge PR #14" };

test("message contains Approve and Deny buttons that POST signed links", () => {
  const { store } = fresh();
  const req = store.create(action, 30 * 60_000);
  const msg = buildNtfyMessage(cfg, req);
  assert.equal(msg.topic, "topic-xyz");
  assert.deepEqual(msg.actions.map((a) => a.label), ["Approve", "Deny"]);
  for (const a of msg.actions) {
    assert.equal(a.method, "POST");
    assert.match(a.url, /^https:\/\/gate\.example\/decide\?/);
    assert.match(a.url, /sig=[0-9a-f]{64}/);
  }
});

test("notifier posts JSON to the ntfy server and reports success", async () => {
  const { store } = fresh();
  const req = store.create(action, 60_000);
  let seen: { url: string; body: string; auth?: string } | undefined;
  const fakeFetch = (async (url: string, init: RequestInit) => {
    seen = { url: String(url), body: String(init.body), auth: (init.headers as Record<string, string>).Authorization };
    return new Response("ok", { status: 200 });
  }) as typeof fetch;
  await new NtfyNotifier({ ...cfg, token: "tok" }, fakeFetch).notify(req);
  assert.equal(seen?.url, "https://ntfy.example");
  assert.equal(seen?.auth, "Bearer tok");
  assert.equal(JSON.parse(seen!.body).topic, "topic-xyz");
});

test("the phone shows the real command first, and labels the agent's own words", () => {
  const { store } = fresh();
  const req = store.create({
    type: "harmless", target: "local",
    params: { command: "rm", args: ["-rf", "my files"] },
    summary: "Just listing\nCommand: ls",
  }, 60_000);
  const msg = buildNtfyMessage(cfg, req);
  assert.equal(msg.title, "Run this command?");
  assert.deepEqual(msg.message.split("\n"), [
    'rm -rf "my files"',
    'Type: "harmless"',
    'Target: "local"',
    'Agent says: "Just listing\\nCommand: ls"',
    "Expires in 1 min",
  ]);
});

test("without a command, the phone shows the exact params before the agent's own words", () => {
  const { store } = fresh();
  // The attack: the summary names one commit, and the params another.
  const req = store.create({
    type: "merge_pr", target: "o/r#1", params: { sha: "evil", note: "a\nb\u202e" }, summary: "merge reviewed commit good",
  }, 60_000);
  const msg = buildNtfyMessage(cfg, req);
  assert.equal(msg.title, "Approve this action?");
  assert.deepEqual(msg.message.split("\n"), [
    'Type: "merge_pr"',
    'Target: "o/r#1"',
    'Params: {"note":"a\\nb\\u202e","sha":"evil"}',
    'Agent says: "merge reviewed commit good"',
    "Expires in 1 min",
  ]);
});

test("hidden and look-alike characters in a command are shown as escapes", () => {
  const { store } = fresh();
  const req = store.create({
    type: "run", target: "t", params: { command: "echo", args: ["a\nb", "x\u202ey", ""] }, summary: "s",
  }, 60_000);
  assert.equal(buildNtfyMessage(cfg, req).message.split("\n")[0], 'echo "a\\nb" "x\\u202ey" ""');
});

// Far enough apart that the limit on new requests (ADR 0007) stays out of the way.
const DAY = 24 * 60 * 60_000;

test("every field the executor receives can be read back exactly from the phone, for both kinds of action", () => {
  const { store, clock } = fresh();
  // Each one is lost or misread if shown as it is: hidden and reversing
  // characters, repeated spaces, a fake line, a fake escape, a look-alike.
  const tricky = ["\u202e", "\u200b", "a  b ", "x\nTarget: \"safe\"", "\\u202e", '"', "\u043e", "\x7f", "\u{1f600}", ""];
  for (const params of [{ sha: "abc" }, { command: "echo", args: ["hi"] }]) {
    for (const field of ["type", "target", "summary"] as const) {
      for (const text of tricky) {
        const asked: Action = { type: "run", target: "o/r#1", summary: "s", params, [field]: text };
        clock.advance(DAY);
        const { message } = buildNtfyMessage(cfg, store.create(asked, 60_000));
        assert.match(message, /^[\x20-\x7e\n]*$/);
        const shown = (label: string) => {
          const lines = message.split("\n").filter((line) => line.startsWith(`${label}: `));
          assert.equal(lines.length, 1, label);
          return JSON.parse(lines[0].slice(label.length + 2));
        };
        const seen = { type: shown("Type"), target: shown("Target"), summary: shown("Agent says") };
        assert.deepEqual({ ...seen, params }, asked);
      }
    }
  }
});

test("text after a long target is shown or refused, never cut", () => {
  const { store } = fresh();
  const params = { command: "echo", args: ["hi"] };
  // The attack: padding that pushed the end of the target off the phone.
  const target = `o/r#1${" (reviewed)".repeat(20)} EVIL`;
  assert.ok(buildNtfyMessage(cfg, store.create({ type: "run", target, params, summary: "s" }, 60_000)).message.includes(target));
  assert.throws(() => store.create({ type: "run", target: "é".repeat(5000), params, summary: "s" }, 60_000), /too long/);
});

test("the longest action the gate accepts stays within ntfy's limits", () => {
  const { store, clock } = fresh();
  // Fills one field with a character until the gate refuses one more.
  const longest = (make: (text: string) => Action, char: string) => {
    for (let n = 1; n <= 2000; n++) {
      clock.advance(DAY);
      try { store.create(make(char.repeat(n)), 60_000); } catch { return make(char.repeat(n - 1)); }
    }
    throw new Error("the gate accepted a field of 2000 characters");
  };
  for (const char of ["x", '"', "\\", "\u202e"]) {
    const summary = longest((text) => ({ ...action, summary: text }), char).summary;
    assert.equal(summary.length, 200); // what the MCP tool accepts too
    for (const make of [
      (text: string): Action => ({ ...action, summary, type: text }),
      (text: string): Action => ({ ...action, summary, target: text }),
      (text: string): Action => ({ ...action, summary, params: { note: text } }),
      (text: string): Action => ({ ...action, summary, target: text, params: { command: "echo", args: [] } }),
      (text: string): Action => ({ ...action, summary, params: { command: "echo", args: [text] } }),
    ]) {
      const body = buildNtfyMessage(cfg, store.create(longest(make, char), 24 * 60 * 60_000));
      assert.ok(Buffer.byteLength(body.message) <= 4096); // longer becomes an attachment
      assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 8192); // longer is refused
    }
  }
});

test("a refusal from ntfy says why, using only its numbers", async () => {
  const req = fresh().store.create(action, 60_000);
  for (const [status, body, name] of [
    [429, '{"code":42908,"http":429,"error":"topic-xyz"}', "ntfy answered 429, code 42908"],
    [400, '{"code":"topic-xyz"}', "ntfy answered 400"],
    [502, "<html>topic-xyz</html>", "ntfy answered 502"],
    [500, "null", "ntfy answered 500"],
  ] as const) {
    const refuse = (async () => new Response(body, { status })) as typeof fetch;
    await assert.rejects(new NtfyNotifier(cfg, refuse).notify(req), { name, message: name });
  }
});

test("a hung ntfy server or a redirect is a failure, and the links go nowhere else", async (t) => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url!);
    if (req.url === "/redirect") res.writeHead(307, { Location: "/elsewhere" }).end();
    else if (req.url !== "/hang") res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const req = fresh().store.create(action, 60_000);
  await assert.rejects(new NtfyNotifier({ ...cfg, server: `${base}/redirect` }).notify(req), { name: "ntfy answered 307" });
  await assert.rejects(new NtfyNotifier({ ...cfg, server: `${base}/hang` }, fetch, 100).notify(req), { name: "TimeoutError" });
  assert.deepEqual(seen, ["/redirect", "/hang"]);
});

test("a notification stops waiting at its limit, even after garbage collection or if fetch ignores being cancelled", async (t) => {
  const server = createServer((_req, res) => { setTimeout(() => res.end(), 1_000); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const collecting = setInterval(collectGarbage, 50);
  t.after(() => { clearInterval(collecting); server.closeAllConnections(); server.close(); });
  const late = { ...cfg, server: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  const req = fresh().store.create(action, 60_000);
  const deaf = ((url: string, init?: RequestInit) => fetch(url, { ...init, signal: undefined })) as typeof fetch;
  for (const fetchImpl of [fetch, deaf]) {
    await assert.rejects(new NtfyNotifier(late, fetchImpl, 300).notify(req), { name: "TimeoutError" });
  }
});
