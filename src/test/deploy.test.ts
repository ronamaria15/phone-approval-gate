import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMIT, wranglerConfig } from "./simulator.js";

const root = fileURLToPath(new URL("../..", import.meta.url));

// Runs a command with nothing from this environment except the search path. On
// Cloudflare's build machine it holds the deploy key, which no test may use.
function run(command: string, args: string[], cwd: string, home: string, env: Record<string, string> = {}) {
  const { status, stdout, stderr } = spawnSync(command, args, {
    cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: home, CI: "1", WRANGLER_SEND_METRICS: "false", ...env },
  });
  return { status, output: stdout + stderr };
}

function scratch(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "deploy-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("npm run deploy deploys nothing when a test fails, and names the commit when all pass", (t) => {
  // The real deploy script, with a stand-in for wrangler that only notes its
  // arguments, and a test command that fails or passes on purpose.
  const dir = scratch(t);
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const bin = join(dir, "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "wrangler"), '#!/bin/sh\necho "$@" > deployed.txt\n');
  chmodSync(join(bin, "wrangler"), 0o755);
  const deployed = join(dir, "deployed.txt");
  const deploy = (testCommand: string, commit = COMMIT) => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { deploy: scripts.deploy, test: testCommand } }));
    return run("npm", ["run", "deploy"], dir, dir, { WORKERS_CI_COMMIT_SHA: commit }).status;
  };

  assert.notEqual(deploy("exit 1"), 0);
  assert.notEqual(deploy("exit 0", ""), 0); // a version must know its commit
  assert.equal(existsSync(deployed), false);
  assert.equal(deploy("exit 0"), 0);
  assert.equal(readFileSync(deployed, "utf8"), `deploy --var GATE_COMMIT:${COMMIT}\n`);
});

test("what would be uploaded is exactly the tested bundle, and nothing else", (t) => {
  const dir = scratch(t);
  const out = join(dir, "out");
  const { status, output } = run(process.execPath,
    [join(root, "node_modules/wrangler/bin/wrangler.js"), "deploy", "--dry-run", "--outdir", out], root, dir);
  assert.equal(status, 0, output);
  assert.doesNotMatch(output, /WARNING/);
  assert.deepEqual(readdirSync(out).sort(), ["README.md", "worker.js"]); // wrangler writes the README itself
  assert.ok(readFileSync(join(out, "worker.js")).equals(readFileSync(join(root, "dist/bundled/worker.js"))));
});

test("a deploy keeps the stored data and the dashboard's settings", () => {
  // Cloudflare deletes a class's data only for an entry whose state says so.
  assert.deepEqual(wranglerConfig.exports, {
    Gate: { type: "durable-object", storage: "sqlite" },
    AttackCheck: { type: "durable-object", storage: "sqlite" },
  });
  assert.equal(wranglerConfig.migrations, undefined);
  assert.equal(wranglerConfig.keep_vars, true);
  assert.equal(wranglerConfig.vars, undefined);
  // Old and unmerged versions must not answer at addresses of their own, and a
  // log of requests would hold the signature of each button press.
  assert.equal(wranglerConfig.preview_urls, false);
  assert.equal(wranglerConfig.observability.logs.invocation_logs, false);
});
