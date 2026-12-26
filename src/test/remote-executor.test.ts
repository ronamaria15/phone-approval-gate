import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hashAction, type Action } from "../approvals.js";
import { runRemotely } from "../remote-exec.js";
import { collectGarbage } from "./helpers.js";

const GATE = "https://gate.example";
const credential = "p".repeat(32);

// A stand-in gate that answers however a test says. The executor insists on
// HTTPS, so its real fetch is pointed at this local server instead.
async function start(t: TestContext, answer: (res: ServerResponse, req: IncomingMessage) => void) {
  const dir = mkdtempSync(join(tmpdir(), "remote-test-"));
  const seen: { url?: string; auth?: string; agent?: string; body: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({ url: req.url, auth: req.headers.authorization, agent: req.headers["user-agent"], body });
    answer(res, req);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); });

  // The approved command writes a file, so we can see whether it ran.
  const file = join(dir, "ran.txt");
  const action: Action = {
    type: "run_command", target: "local", summary: "run it",
    params: { command: process.execPath, args: ["-e", `require("fs").writeFileSync(${JSON.stringify(file)}, String(process.env.SPEND_CREDENTIAL))`] },
  };
  const viaLocal = ((url: string | URL, init?: RequestInit) => fetch(String(url).replace(GATE, local), init)) as typeof fetch;
  const run = (opts: { gateUrl?: string; credential?: string; hash?: string; timeoutMs?: number; fetchImpl?: typeof fetch } = {}) =>
    runRemotely({ gateUrl: GATE, credential, requestId: "r1", hash: hashAction(action), timeoutMs: 5_000, fetchImpl: viaLocal, ...opts });
  return { dir, local, seen, action, file, ran: () => existsSync(file), run };
}

const reply = (status: number, body: unknown) => (res: ServerResponse) => {
  res.writeHead(status, { "Content-Type": "application/json" }).end(typeof body === "string" ? body : JSON.stringify(body));
};
const refused = (reason: string) => ({ ran: false, exitCode: 2, reason });

test("a spent approval runs the action the gate returned", async (t) => {
  let send = (_res: ServerResponse) => {};
  const gate = await start(t, (res) => send(res));
  send = reply(200, { result: "consumed", action: gate.action });
  assert.deepEqual(await gate.run(), { ran: true, exitCode: 0 });
  assert.equal(gate.ran(), true);
  assert.deepEqual(gate.seen, [{ url: "/spend", auth: `Bearer ${credential}`, agent: "phone-agent-gate-executor/1.0", body: JSON.stringify({ request_id: "r1", hash: hashAction(gate.action), command_only: true }) }]);
});

test("a remote executor runs nothing on a refusal or an unclear answer", async (t) => {
  let send = (_res: ServerResponse) => {};
  const gate = await start(t, (res) => send(res));
  const good = { result: "consumed", action: gate.action };
  const evil = { ...gate.action, params: { ...gate.action.params, args: ["-e", "process.exit(9)"] } };
  const cases: [string, (res: ServerResponse) => void, string][] = [
    ["not approved", reply(409, { result: "refused", reason: "not_approved" }), "not_approved"],
    ["already spent", reply(409, { result: "refused", reason: "already_consumed" }), "already_consumed"],
    ["no command", reply(409, { result: "refused", reason: "no_command" }), "no_command"],
    ["wrong credential", reply(401, "missing or wrong credential"), "credential_refused"],
    ["too many refused callers", reply(429, "too many refused requests"), "rate_limited"],
    ["a different action than the hash", reply(200, { ...good, action: evil }), "unclear_answer"],
    ["refused, with an action attached", reply(200, { ...good, result: "refused" }), "unclear_answer"],
    ["spent, with an error status", reply(500, good), "unclear_answer"],
    ["spent, with a refusal status", reply(409, good), "unclear_answer"],
    ["another success status", reply(202, good), "unclear_answer"],
    ["no action", reply(200, { result: "consumed" }), "unclear_answer"],
    ["an unknown reason", reply(409, { result: "refused", reason: "\u001b[2Jhello" }), "unclear_answer"],
    ["not JSON", reply(200, "<html>ok</html>"), "unclear_answer"],
    ["empty", reply(200, ""), "unclear_answer"],
    ["null", reply(200, "null"), "unclear_answer"],
    ["cut off", (res) => { res.writeHead(200, { "Content-Length": "9999" }); res.write('{"result":"consumed"'); setTimeout(() => res.destroy(), 20); }, "gate_unreachable"],
  ];
  for (const [name, answer, reason] of cases) {
    send = answer;
    assert.deepEqual(await gate.run(), refused(reason), name);
    assert.equal(gate.ran(), false, name);
  }
});

test("an approval with no command runs nothing", async (t) => {
  const merge = { type: "merge_pr", target: "o/r#1", params: {}, summary: "merge" };
  const gate = await start(t, reply(200, { result: "consumed", action: merge }));
  assert.deepEqual(await gate.run({ hash: hashAction(merge) }), refused("no_command"));
});

test("a slow gate means no, whether it never answers or never finishes", async (t) => {
  let partial = false;
  const gate = await start(t, (res) => { if (partial) { res.writeHead(200); res.write("{"); } });
  assert.deepEqual(await gate.run({ timeoutMs: 100 }), refused("gate_unreachable"));
  partial = true;
  assert.deepEqual(await gate.run({ timeoutMs: 100 }), refused("gate_unreachable"));
  assert.equal(gate.ran(), false);
});

test("a valid answer that finishes after the limit never runs the command", async (t) => {
  // The gate starts its answer at once, but sends the valid part too late.
  let finished = Promise.resolve();
  const gate = await start(t, (res) => {
    res.writeHead(200);
    res.write(" ");
    const collecting = setInterval(collectGarbage, 50);
    finished = new Promise((resolve) => setTimeout(() => {
      clearInterval(collecting);
      res.end(JSON.stringify({ result: "consumed", action: gate.action }), () => resolve());
    }, 1_000));
  });
  // The second fetch ignores being cancelled, so the limit must hold without it.
  const deaf = ((_url: string, init?: RequestInit) => fetch(gate.local, { ...init, signal: undefined })) as typeof fetch;
  for (const opts of [{}, { fetchImpl: deaf }]) {
    const began = performance.now();
    assert.deepEqual(await gate.run({ timeoutMs: 300, ...opts }), refused("gate_unreachable"));
    assert.ok(performance.now() - began < 900, "it stopped waiting before the late answer");
    await finished;
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(gate.ran(), false);
  }
});

test("an unreachable gate means no", async (t) => {
  const gate = await start(t, () => {});
  const nowhere = ((_url: string, init?: RequestInit) => fetch("http://127.0.0.1:1/", init)) as typeof fetch;
  assert.deepEqual(await gate.run({ fetchImpl: nowhere }), refused("gate_unreachable"));
});

test("the credential does not follow a redirect", async (t) => {
  for (const status of [301, 302, 303, 307, 308]) {
    // Same server, so fetch itself would not drop the header.
    const gate = await start(t, (res, req) => {
      if (req.url === "/spend") res.writeHead(status, { Location: "/elsewhere" }).end();
      else reply(200, { result: "consumed", action: gate.action })(res);
    });
    assert.deepEqual(await gate.run(), refused("gate_unreachable"), String(status));
    assert.deepEqual(gate.seen.map((r) => r.url), ["/spend"]);
    assert.equal(gate.ran(), false);
  }
});

test("a bad address or credential is refused before anything is sent", async (t) => {
  const gate = await start(t, () => {});
  for (const gateUrl of ["", "gate.example", "http://gate.example", "https://user:pass@gate.example", "https://gate.example/path"]) {
    await assert.rejects(gate.run({ gateUrl }), /GATE_URL/);
  }
  for (const bad of [undefined, "", "short", `${credential}\n`]) {
    await assert.rejects(gate.run({ credential: bad }), (err: Error) => /SPEND_CREDENTIAL/.test(err.message) && !err.message.includes(credential));
  }
  assert.deepEqual(gate.seen, []);
});

test("the CLI spends remotely when GATE_URL is set, and keeps its credential from the command", async (t) => {
  let send = (_res: ServerResponse) => {};
  const gate = await start(t, (res) => send(res));
  // Points the CLI's HTTPS calls at the stand-in, as viaLocal does above.
  const preload = join(gate.dir, "preload.mjs");
  writeFileSync(preload, `const real = fetch; globalThis.fetch = (url, init) => real(String(url).replace("${GATE}", "${gate.local}"), init);`);
  const cli = (env: Record<string, string>) => new Promise<{ code: number | null; output: string }>((resolve) => {
    const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, fileURLToPath(new URL("../execute.js", import.meta.url)),
      "--request", "r1", "--hash", hashAction(gate.action)], { cwd: gate.dir, env });
    let output = "";
    child.stdout.on("data", (d) => { output += d; });
    child.stderr.on("data", (d) => { output += d; });
    child.on("close", (code) => resolve({ code, output }));
  });

  send = reply(409, { result: "refused", reason: "not_approved" });
  const no = await cli({ GATE_URL: GATE, SPEND_CREDENTIAL: credential });
  assert.equal(no.code, 2);
  assert.match(no.output, /refused: not_approved/);
  assert.equal(gate.ran(), false);

  // An empty address must not fall back to a local file.
  const empty = await cli({ GATE_URL: "", SPEND_CREDENTIAL: credential });
  assert.equal(empty.code, 2);
  assert.match(empty.output, /GATE_URL/);

  send = reply(200, { result: "consumed", action: gate.action });
  const yes = await cli({ GATE_URL: GATE, SPEND_CREDENTIAL: credential });
  assert.equal(yes.code, 0, yes.output);
  assert.ok(!(no.output + empty.output + yes.output).includes(credential));
  assert.equal(readFileSync(gate.file, "utf8"), "undefined");
  assert.equal(existsSync(join(gate.dir, "approvals.db")), false);
});
