import { createHash, timingSafeEqual } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { ApprovalStore } from "./approvals.js";
import { readConfig, type WorkerSettings } from "./config.js";
import { openDurableDatabase, type DurableStorage } from "./durable-db.js";
import { createMcpServer } from "./mcp.js";
import { NtfyNotifier } from "./notify.js";
import { handleDecision } from "./webhook.js";

export interface Env extends WorkerSettings {
  GATE: { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } };
  OWNER_ID?: string;
  OWNER_NAME?: string;
}

// The only addresses the gate answers.
const PATHS = ["/decide", "/mcp", "/spend"];

// Compares digests, so the time taken says nothing about how close a guess was.
const digest = (text: string) => createHash("sha256").update(text).digest();
const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

const SpendBody = z.object({ request_id: z.string(), hash: z.string() });
const refused = (status: number, reason: string) => Response.json({ result: "refused", reason }, { status });

// The Durable Object: the only copy of the requests and the audit log. It is
// not on the internet; only the Worker below can call it.
export class Gate {
  private store: ApprovalStore;
  private config: ReturnType<typeof readConfig>;
  private ownerId: string;

  constructor(state: { storage: DurableStorage }, env: Env) {
    // The Worker checks this too. The object must not rely on its caller.
    this.config = readConfig(env);
    this.ownerId = env.OWNER_ID ?? "owner";
    this.store = new ApprovalStore(openDurableDatabase(state.storage, this.ownerId, env.OWNER_NAME ?? "Owner"));
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    const { webhookSecret, requestCredential, spendCredential } = this.config;
    if (pathname === "/mcp") {
      return this.refuseCaller(request, "mcp", requestCredential, spendCredential) ?? this.mcp(request);
    }
    if (pathname === "/spend") {
      return this.refuseCaller(request, "spend", spendCredential, requestCredential) ?? this.spend(request);
    }
    const { status, message } = handleDecision(this.store, webhookSecret, searchParams, this.ownerId);
    return new Response(message, { status });
  }

  // Runs before anything in the request body is read. The caller always gets
  // the same answer; only the log says what was wrong.
  private refuseCaller(request: Request, place: string, expected: string, other: string): Response | null {
    const header = request.headers.get("Authorization");
    const given = /^Bearer +(\S+)$/i.exec(header ?? "")?.[1] ?? "";
    if (!same(given, expected)) {
      this.store.countRefusal(place,
        header === null ? "missing_credential" : same(given, other) ? "other_credential" : "wrong_credential");
      return new Response("missing or wrong credential", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
    }
    return request.method === "POST" ? null : new Response("use POST", { status: 405, headers: { Allow: "POST" } });
  }

  // Each request gets its own MCP server, because the gate keeps its state in
  // the database and not in a session.
  private async mcp(request: Request): Promise<Response> {
    const server = createMcpServer(this.store, new NtfyNotifier(this.config.ntfy), console.error);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
  }

  // Spends an approval and hands over the approved action in the same answer,
  // so the executor runs what was approved and not what someone told it.
  private async spend(request: Request): Promise<Response> {
    const body = SpendBody.safeParse(await request.json().catch(() => null));
    if (!body.success) {
      this.store.countRefusal("spend", "bad_request");
      return refused(400, "bad_request");
    }
    const { request_id, hash } = body.data;
    const outcome = this.store.consume(request_id, hash);
    if (outcome.result === "refused") {
      // The store logs every other refusal against its request.
      if (outcome.reason === "not_found") this.store.countRefusal("spend", "not_found");
      return refused(409, outcome.reason);
    }
    return Response.json({ result: "consumed", action: this.store.get(request_id)!.action });
  }
}

// The Worker: what the internet reaches. It passes on the known addresses, and
// the object above checks the signature or credential.
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      readConfig(env);
    } catch (err) {
      console.error(`${(err as Error).message}. Refusing everything.`);
      return new Response("gate is not configured", { status: 503 });
    }
    const { protocol, pathname } = new URL(request.url);
    // Anyone on the way can read a credential sent without HTTPS.
    if (protocol !== "https:") return new Response("use HTTPS", { status: 403 });
    if (!PATHS.includes(pathname) || (pathname === "/decide" && request.method !== "POST")) {
      return new Response("not found", { status: 404 });
    }
    return env.GATE.get(env.GATE.idFromName("gate")).fetch(request);
  },
};
