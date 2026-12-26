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
  // The npm that runs these tests. On Cloudflare's build machine, the npm on the
  // search path did not start in this test's empty home folder.
  const npm = process.env.npm_execpath;
  if (npm) {
    writeFileSync(join(bin, "npm"), `#!/bin/sh\nexec "${process.execPath}" "${npm}" "$@"\n`);
    chmodSync(join(bin, "npm"), 0o755);
  }
  const deployed = join(dir, "deployed.txt");
  const deploy = (testCommand: string, commit = COMMIT) => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { deploy: scripts.deploy, test: testCommand } }));
    return run("npm", ["run", "deploy"], dir, dir, { PATH: `${bin}:${process.env.PATH}`, WORKERS_CI_COMMIT_SHA: commit });
  };

  // Check the reason too, or an npm that never started would look like a stop.
  const failed = deploy("exit 7");
  assert.equal(failed.status, 7, failed.output);
  const unnamed = deploy("exit 0", ""); // a version must know its commit
  assert.notEqual(unnamed.status, 0);
  assert.match(unnamed.output, /WORKERS_CI_COMMIT_SHA: is missing/);
  assert.equal(existsSync(deployed), false);
  const passed = deploy("exit 0");
  assert.equal(passed.status, 0, passed.output);
  assert.equal(readFileSync(deployed, "utf8"), `deploy --var GATE_COMMIT:${COMMIT}\n`);
});

test("a build removes the compiled files of a source that is gone", (t) => {
  // The real build script, with stand-ins for the compiler and the bundler.
  const dir = scratch(t);
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const bin = join(dir, "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["tsc", "npm"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\nmkdir -p dist && echo built > dist/${name}.js\n`);
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(join(dir, "package.json"), "{}");
  const build = () => run("sh", ["-c", scripts.build], dir, dir, { PATH: `${bin}:${process.env.PATH}` });
  assert.equal(build().status, 0); // also when there is no dist yet
  mkdirSync(join(dir, "dist/test"));
  writeFileSync(join(dir, "dist/test/removed.test.js"), "");
  const { status, output } = build();
  assert.equal(status, 0, output);
  assert.deepEqual(readdirSync(join(dir, "dist")).sort(), ["npm.js", "tsc.js"]);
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
