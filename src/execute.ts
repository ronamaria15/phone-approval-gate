import { parseArgs } from "node:util";
import { openDatabase, sqliteFile } from "./db.js";
import { ApprovalStore } from "./approvals.js";
import { runGated } from "./gate-exec.js";
import { runRemotely } from "./remote-exec.js";

// Usage: node dist/execute.js --request <id> --hash <hash>
// Runs the approved command, and only if its approval is valid and unused.
// With GATE_URL set, it spends the approval at that address, using
// SPEND_CREDENTIAL. Without it, it opens the local database file.
// It takes no command of its own: extra arguments are refused, not ignored.
function parse(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: { request: { type: "string" }, hash: { type: "string" } },
  });
  if (!values.request || !values.hash) throw new Error("--request and --hash are both required");
  return { requestId: values.request, hash: values.hash };
}

const env = process.env;

function runLocally(opts: { requestId: string; hash: string }) {
  const db = openDatabase(env.DB_PATH ?? "./approvals.db", env.OWNER_ID ?? "owner", env.OWNER_NAME ?? "Owner");
  const outcome = runGated(new ApprovalStore(sqliteFile(db)), opts);
  db.close();
  return outcome;
}

try {
  const opts = parse(process.argv.slice(2));
  const outcome = env.GATE_URL === undefined
    ? runLocally(opts)
    : await runRemotely({ ...opts, gateUrl: env.GATE_URL, credential: env.SPEND_CREDENTIAL });
  if (!outcome.ran) {
    console.error(`[phone-agent-gate] refused: ${outcome.reason}. Nothing was run.`);
    process.exit(2);
  }
  process.exit(outcome.exitCode);
} catch (err) {
  console.error(`[phone-agent-gate] ${(err as Error).message}`);
  process.exit(2);
}
