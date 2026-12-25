import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

export const SECRET = "s".repeat(32); // the shortest secret the gate accepts

const dist = fileURLToPath(new URL("..", import.meta.url));

// The files that make up each Worker, starting with its entry point. Anything
// missing here fails to load, so a new import must be added on purpose.
const deployed = ["worker.js", "webhook.js", "approvals.js", "command.js", "durable-db.js", "sign.js"];
const workers = {
  deployed,
  test: ["test/test-worker.js", "test/store-cases.js", ...deployed],
};

// Runs a built Worker in Cloudflare's local simulator. Nothing here contacts
// Cloudflare: no account, no telemetry, and the Worker's own calls are blocked.
export function simulate(worker: keyof typeof workers, bindings: Record<string, string> = { WEBHOOK_SECRET: SECRET }, dataDir?: string) {
  const mf = new Miniflare(convertV4MiniflareOptions({
    cf: false,
    telemetry: { enabled: false },
    resourcePersistencePath: dataDir, // in memory when not set
    workers: [{
      name: "gate",
      modulesRoot: dist,
      modules: workers[worker].map((file) => ({ type: "ESModule" as const, path: join(dist, file) })),
      compatibilityDate: "2026-12-17",
      compatibilityFlags: ["nodejs_compat"],
      durableObjects: { GATE: { className: "Gate", useSQLite: true } },
      bindings,
      outboundService: () => { throw new Error("a test tried to reach the internet"); },
    }],
  }));
  // Talks straight to one Durable Object, which nobody on the internet can do.
  const callObject = async (path: string, body = "", object = "gate") => {
    const gate = await mf.getDurableObjectNamespace("GATE");
    return gate.get(gate.idFromName(object)).fetch(`http://object${path}`, { method: "POST", body });
  };
  return { mf, callObject };
}
