import { parseArgs } from "node:util";
import { runRemotely } from "./remote-exec.js";

// Usage: node dist/execute.js --request <id> --hash <hash>
// Runs the approved command, and only if its approval is valid and unused.
// It spends the approval at the gate's address, GATE_URL, using SPEND_CREDENTIAL.
// It takes no command of its own: extra arguments are refused, not ignored.
function parse(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: { request: { type: "string" }, hash: { type: "string" } },
  });
  if (!values.request || !values.hash) throw new Error("--request and --hash are both required");
  return { requestId: values.request, hash: values.hash };
}

try {
  const opts = parse(process.argv.slice(2));
  const outcome = await runRemotely({ ...opts, gateUrl: process.env.GATE_URL, credential: process.env.SPEND_CREDENTIAL });
  if (!outcome.ran) {
    console.error(`[phone-agent-gate] refused: ${outcome.reason}. Nothing was run.`);
    process.exit(2);
  }
  process.exit(outcome.exitCode);
} catch (err) {
  console.error(`[phone-agent-gate] ${(err as Error).message}`);
  process.exit(2);
}
