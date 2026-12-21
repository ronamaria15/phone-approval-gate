import { openDatabase } from "./db.js";
import { ApprovalStore } from "./approvals.js";
import { runGated } from "./gate-exec.js";

// Usage: node dist/execute.js --request <id> --hash <hash> -- <command> [args...]
// Runs the command only if its approval is valid and unused.
function parse(argv: string[]) {
  const sep = argv.indexOf("--");
  if (sep < 0) throw new Error("missing -- before the command");
  const flags = argv.slice(0, sep);
  const get = (name: string) => {
    const i = flags.indexOf(`--${name}`);
    if (i < 0 || !flags[i + 1]) throw new Error(`missing --${name}`);
    return flags[i + 1];
  };
  const [command, ...args] = argv.slice(sep + 1);
  if (!command) throw new Error("no command given after --");
  return { requestId: get("request"), hash: get("hash"), command, args };
}

const env = process.env;
try {
  const opts = parse(process.argv.slice(2));
  const db = openDatabase(env.DB_PATH ?? "./approvals.db", env.OWNER_ID ?? "owner", env.OWNER_NAME ?? "Owner");
  const outcome = runGated(new ApprovalStore(db), opts);
  db.close();
  if (!outcome.ran) {
    console.error(`[phone-agent-gate] refused: ${outcome.reason}. Nothing was run.`);
    process.exit(2);
  }
  process.exit(outcome.exitCode);
} catch (err) {
  console.error(`[phone-agent-gate] ${(err as Error).message}`);
  process.exit(2);
}
