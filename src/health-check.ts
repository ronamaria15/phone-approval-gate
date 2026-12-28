import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ATTACKS } from "./attack-check.js";
import { httpsOrigin } from "./config.js";
import { withTimeLimit } from "./time-limit.js";

// "merging" is not there if the owner never set it up. That is healthy.
const Health = z.object({ status: z.string(), commit: z.string(), merging: z.string().optional() });
const Attacks = z.union([
  z.object({ commit: z.string(), attacks: z.record(z.string(), z.string()) }),
  z.object({ result: z.string() }), // it did not run
]);

// Asks the deployed gate whether this exact version is answering, is set up,
// and refuses the database attacks (ADR 0008). A deploy takes a few minutes,
// so it keeps asking until the time is up. Anything unclear is a failure.
export async function checkHealth(opts: {
  gateUrl: string | undefined;
  commit: string;
  fetchImpl?: typeof fetch;
  waitMs?: number;
  pauseMs?: number;
}): Promise<{ ok: boolean; message: string }> {
  const { commit, fetchImpl = fetch, waitMs = 15 * 60_000, pauseMs = 15_000 } = opts;
  const origin = httpsOrigin("GATE_URL", opts.gateUrl);

  const ask = async <T>(path: string, shape: z.ZodType<T>): Promise<T | string> => {
    let status: number;
    let text: string;
    try {
      ({ status, text } = await withTimeLimit(15_000, async (signal) => {
        const res = await fetchImpl(`${origin}${path}`, {
          // Cloudflare can block a client that sends only its library's name.
          headers: { "User-Agent": "phone-agent-gate-health-check/1.0" },
          redirect: "error",
          signal,
        });
        return { status: res.status, text: await res.text() };
      }));
    } catch {
      return `${path} did not answer`;
    }
    try {
      return shape.parse(JSON.parse(text));
    } catch {
      return `${path} gave an unexpected answer, with status ${status}`;
    }
  };

  // "again" means that a deploy still in progress could explain it.
  const look = async (): Promise<{ ok: boolean; message: string; again?: boolean }> => {
    const health = await ask("/health", Health);
    if (typeof health === "string") return { ok: false, message: health, again: true };
    if (health.commit !== commit) return { ok: false, message: "the new version is not answering. Look at the build in Cloudflare", again: true };
    if (health.status === "not configured") {
      return { ok: false, message: "the new version is answering, but a setting is missing or wrong, so it refuses everything. The Worker's log in Cloudflare names the setting" };
    }
    if (health.status === "not at its own address") {
      return { ok: false, message: "GATE_URL and the gate's PUBLIC_BASE_URL are different addresses, so the buttons on the phone go somewhere else" };
    }
    // Quoted, so that text from the address stays on one line.
    if (health.status !== "ok") return { ok: false, message: `the gate says ${JSON.stringify(health.status)}`, again: true };

    const answer = await ask("/attack-check", Attacks);
    if (typeof answer === "string") return { ok: false, message: answer, again: true };
    if (!("attacks" in answer)) return { ok: false, message: `the attack check says ${JSON.stringify(answer.result)}`, again: true };
    if (answer.commit !== commit) return { ok: false, message: "the attack check is answering for another version", again: true };
    const open = ATTACKS.filter(({ name }) => answer.attacks[name] !== "refused").map(({ name }) => name);
    if (open.length > 0) return { ok: false, message: `do not trust this gate. These database attacks were not refused: ${open.join(", ")}` };
    // After the attacks, because those matter more. Waiting does not mend a setting.
    if (health.merging !== undefined && health.merging !== "on") {
      return { ok: false, message: `merging is off, so the gate cannot merge. It says ${JSON.stringify(health.merging)}. The Worker's log in Cloudflare names the setting` };
    }
    return { ok: true, message: `healthy: ${commit} is answering, and it refused all ${ATTACKS.length} database attacks` };
  };

  const end = performance.now() + waitMs;
  for (;;) {
    const { ok, message, again } = await look();
    if (!again || performance.now() + pauseMs > end) return { ok, message };
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
}

// Usage: GATE_URL=https://... GATE_COMMIT=<commit> node dist/health-check.js
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { ok, message } = await checkHealth({ gateUrl: process.env.GATE_URL || undefined, commit: process.env.GATE_COMMIT ?? "" })
    .catch((err: Error) => ({ ok: false, message: err.message }));
  // GitHub shows a line that starts with ::error:: at the top of the run.
  console.log(ok ? message : `::error::Health check failed: ${message}`);
  process.exit(ok ? 0 : 1);
}
