import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

export const SECRET = "s".repeat(32); // the shortest secret the gate accepts
export const REQUEST_CREDENTIAL = "r".repeat(32);
export const SPEND_CREDENTIAL = "p".repeat(32);

// A complete, valid configuration. None of these values are real.
export const CONFIG: Record<string, string> = {
  WEBHOOK_SECRET: SECRET,
  REQUEST_CREDENTIAL,
  SPEND_CREDENTIAL,
  NTFY_TOPIC: "t".repeat(32),
  NTFY_TOKEN: "k".repeat(32),
  NTFY_SERVER: "https://ntfy.example",
  PUBLIC_BASE_URL: "https://gate.example",
};

// The bundles that `npm run build` makes. "deployed" is the exact file that
// will run on Cloudflare; "test" adds calls that must never be deployed.
const bundles = fileURLToPath(new URL("../bundled", import.meta.url));
const workers = { deployed: "worker.js", test: "test/test-worker.js" };

export interface Options {
  bindings?: Record<string, string>;
  dataDir?: string; // in memory when not set
  // Stands in for every server the Worker calls, which should only be ntfy.
  outbound?: (request: { url: string; headers: { get(name: string): string | null }; text(): Promise<string> }) => Promise<Response>;
}

// Runs a built Worker in Cloudflare's local simulator. Nothing here contacts
// Cloudflare: no account, no telemetry, and the Worker's own calls are blocked.
export function simulate(worker: keyof typeof workers, { bindings = CONFIG, dataDir, outbound }: Options = {}) {
  const logs: string[] = []; // everything the Worker wrote to its console
  const mf = new Miniflare(convertV4MiniflareOptions({
    handleStructuredLogs: ({ message }: { message: string }) => { logs.push(message); },
    cf: false,
    telemetry: { enabled: false },
    resourcePersistencePath: dataDir,
    workers: [{
      name: "gate",
      modulesRoot: bundles,
      modules: [{ type: "ESModule" as const, path: join(bundles, workers[worker]) }],
      compatibilityDate: "2026-12-17",
      compatibilityFlags: ["nodejs_compat"],
      durableObjects: { GATE: { className: "Gate", useSQLite: true } },
      bindings,
      outboundService: (outbound ?? (() => { throw new Error("a test tried to reach the internet"); })) as never,
    }],
  }));
  // Talks straight to one Durable Object, which nobody on the internet can do.
  const callObject = async (path: string, body = "", object = "gate") => {
    const gate = await mf.getDurableObjectNamespace("GATE");
    return gate.get(gate.idFromName(object)).fetch(`https://object${path}`, { method: "POST", body });
  };
  return { mf, callObject, logs };
}
