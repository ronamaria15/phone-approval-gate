import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

export const SECRET = "s".repeat(32); // the shortest secret the gate accepts
export const REQUEST_CREDENTIAL = "r".repeat(32);
export const SPEND_CREDENTIAL = "p".repeat(32);
export const OWNER_CREDENTIAL = "o".repeat(32);

// A complete, valid configuration. None of these values are real.
export const CONFIG: Record<string, string> = {
  WEBHOOK_SECRET: SECRET,
  REQUEST_CREDENTIAL,
  SPEND_CREDENTIAL,
  OWNER_CREDENTIAL,
  PUBLIC_BASE_URL: "https://gate.example",
};

export const COMMIT = "c".repeat(40); // the version that a deploy would name

// The settings that wrangler deploys with, so the tests cannot differ from them.
export const wranglerConfig = JSON.parse(
  readFileSync(new URL("../../wrangler.jsonc", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, ""));
const durableObjects = Object.fromEntries(wranglerConfig.durable_objects.bindings.map(
  ({ name, class_name }: { name: string; class_name: string }) =>
    [name, { className: class_name, useSQLite: wranglerConfig.exports[class_name].storage === "sqlite" }]));

// The bundles that `npm run build` makes. "deployed" is the exact file that
// will run on Cloudflare; "test" adds calls that must never be deployed.
const bundles = fileURLToPath(new URL("../bundled", import.meta.url));
const workers = { deployed: "worker.js", test: "test/test-worker.js" };

export interface Options {
  bindings?: Record<string, string>;
  dataDir?: string; // in memory when not set
  // Stands in for every server the Worker calls, which should only be Google and GitHub.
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
      compatibilityDate: wranglerConfig.compatibility_date,
      compatibilityFlags: wranglerConfig.compatibility_flags,
      durableObjects,
      bindings: { GATE_COMMIT: COMMIT, ...bindings },
      outboundService: (outbound ?? (() => { throw new Error("a test tried to reach the internet"); })) as never,
    }],
  }));
  // Talks straight to one Durable Object, which nobody on the internet can do.
  const callObject = async (path: string, body = "", object = "gate", headers: Record<string, string> = {}) => {
    const gate = await mf.getDurableObjectNamespace("GATE");
    return gate.get(gate.idFromName(object)).fetch(`https://object${path}`, { method: "POST", headers, body });
  };
  return { mf, callObject, logs };
}
