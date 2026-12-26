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

// The largest body the gate reads. The largest action the phone can show needs
// about 8 KB, even with every character written as an escape (ADR 0007).
const MAX_BODY_BYTES = 32 * 1024;

// Reads the body in pieces and stops at the limit, whatever length the caller
// claimed. A connection that breaks partway is "unreadable".
async function readBody(request: Request): Promise<{ text: string } | { problem: "too_large" | "unreadable" }> {
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    try {
      for (let part = await reader.read(); !part.done; part = await reader.read()) {
        size += part.value.byteLength;
        if (size > MAX_BODY_BYTES) {
          reader.cancel().catch(() => {}); // the answer does not wait for this
          return { problem: "too_large" };
        }
        text += decoder.decode(part.value, { stream: true });
      }
    } catch {
      return { problem: "unreadable" };
    }
  }
  return { text: text + decoder.decode() };
}

// Compares digests, so the time taken says nothing about how close a guess was.
const digest = (text: string) => createHash("sha256").update(text).digest();
const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

const bearer = (request: Request) => /^Bearer +(\S+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1] ?? "";

const SpendBody = z.object({ request_id: z.string(), hash: z.string(), command_only: z.literal(true).optional() });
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
    const { protocol, pathname, searchParams } = new URL(request.url);
    const { webhookSecret, requestCredential, spendCredential } = this.config;
    if (protocol !== "https:") {
      return this.refuseInsecure(request, pathname === "/mcp" ? "mcp" : pathname === "/spend" ? "spend" : "decide");
    }
    if (pathname === "/mcp" || pathname === "/spend") {
      const mcp = pathname === "/mcp";
      const place = mcp ? "mcp" : "spend";
      const no = mcp
        ? this.refuseCaller(request, place, requestCredential, spendCredential)
        : this.refuseCaller(request, place, spendCredential, requestCredential);
      if (no) return no;
      const body = await readBody(request);
      if ("problem" in body) {
        this.store.countRefusal(place, body.problem);
        return body.problem === "too_large"
          ? new Response("request is too large", { status: 413 })
          : new Response("could not read the request", { status: 400 });
      }
      return mcp ? this.mcp(request, body.text) : this.spend(body.text);
    }
    const { status, message } = handleDecision(this.store, webhookSecret, searchParams, this.ownerId);
    // 400 and 403 mean there was no valid signature. Anyone who has one is
    // always told what happened.
    return status === 400 || status === 403 ? this.refuseStranger("decide", message, status) : new Response(message, { status });
  }

  // The answer to a caller who proved nothing. After too many in a day they all
  // get 429. A good credential or signature never comes here, so a stranger's
  // flood cannot lock out the owner, the agent, or the executor (ADR 0007).
  private refuseStranger(place: string, message: string, status: number, headers?: Record<string, string>): Response {
    return this.store.isFlooded(place)
      ? new Response("too many refused requests", { status: 429 })
      : new Response(message, { status, headers });
  }

  // Anyone on the way can read what is sent without HTTPS. If that included a
  // working credential, the log says so, because the owner must replace it.
  private refuseInsecure(request: Request, place: string): Response {
    const given = bearer(request);
    const exposed = same(given, this.config.requestCredential) || same(given, this.config.spendCredential);
    this.store.countRefusal(place, exposed ? "exposed_credential" : "not_https");
    // A decision names its request in the address, so the request's log says so.
    const id = place === "decide" ? new URL(request.url).searchParams.get("request") : null;
    if (id) this.store.noteRefusal(id, "rejected", "not_https");
    return this.refuseStranger(place, "use HTTPS", 403);
  }

  // Runs before anything in the request body is read. The caller always gets
  // the same answer; only the log says what was wrong.
  private refuseCaller(request: Request, place: string, expected: string, other: string): Response | null {
    const given = bearer(request);
    if (!same(given, expected)) {
      this.store.countRefusal(place,
        !request.headers.has("Authorization") ? "missing_credential" : same(given, other) ? "other_credential" : "wrong_credential");
      return this.refuseStranger(place, "missing or wrong credential", 401, { "WWW-Authenticate": "Bearer" });
    }
    if (request.method === "POST") return null;
    this.store.countRefusal(place, "wrong_method");
    return new Response("use POST", { status: 405, headers: { Allow: "POST" } });
  }

  // Each request gets its own MCP server, because the gate keeps its state in
  // the database and not in a session.
  private async mcp(request: Request, body: string): Promise<Response> {
    const server = createMcpServer(this.store, new NtfyNotifier(this.config.ntfy), console.error);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(new Request(request.url, { method: "POST", headers: request.headers, body }));
  }

  // Spends an approval and hands over the approved action in the same answer,
  // so the executor runs what was approved and not what someone told it.
  private spend(text: string): Response {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    const body = SpendBody.safeParse(json);
    if (!body.success) {
      this.store.countRefusal("spend", "bad_request");
      const named = z.object({ request_id: z.string() }).safeParse(json);
      if (named.success) this.store.noteRefusal(named.data.request_id, "refused", "bad_request");
      return refused(400, "bad_request");
    }
    const { request_id, hash, command_only } = body.data;
    const outcome = this.store.consume(request_id, hash, command_only); // logs any refusal
    if (outcome.result === "refused") return refused(409, outcome.reason);
    return Response.json({ result: "consumed", action: this.store.get(request_id)!.action });
  }
}

// The Worker: what the internet reaches. It passes on the known addresses, and
// the object above checks for HTTPS and the signature or credential, because
// only the object can log a refusal.
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      readConfig(env);
    } catch (err) {
      console.error(`${(err as Error).message}. Refusing everything.`);
      return new Response("gate is not configured", { status: 503 });
    }
    const { pathname } = new URL(request.url);
    if (!PATHS.includes(pathname) || (pathname === "/decide" && request.method !== "POST")) {
      return new Response("not found", { status: 404 });
    }
    return env.GATE.get(env.GATE.idFromName("gate")).fetch(request);
  },
};
