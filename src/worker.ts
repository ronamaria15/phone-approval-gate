import { createHash, timingSafeEqual } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { ApprovalStore } from "./approvals.js";
import { APPROVE_FILES } from "./approve-page.js";
import { ChromeNotifier } from "./chrome-notify.js";
import { readConfig, type WorkerSettings } from "./config.js";
import { openDurableDatabase, type DurableStorage } from "./durable-db.js";
import { createMcpServer } from "./mcp.js";
import { describeMerge, MERGE_TIMES, Merger, readMergeSettings } from "./merge.js";
import { NtfyNotifier } from "./notify.js";
import { PhoneSetups } from "./phone-setups.js";
import { handleSetup, isSetupPath, pageResponse } from "./setup.js";
import { SETUP_FILES } from "./setup-page.js";
import { handleDecision, handleView } from "./webhook.js";

export { AttackCheck } from "./attack-check.js"; // Cloudflare needs both classes here

interface Objects {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

export interface Env extends WorkerSettings {
  GATE: Objects;
  ATTACK_CHECK: Objects;
  GATE_COMMIT?: string; // the commit this version was built from, set by `npm run deploy`
  OWNER_ID?: string;
  OWNER_NAME?: string;
}

// The addresses that lead to the gate's data.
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

// Which of the gate's doors an address belongs to. The refusals are counted by it.
const placeOf = (pathname: string) =>
  pathname === "/mcp" ? "mcp" : pathname === "/spend" ? "spend" : isSetupPath(pathname) ? "setup" : isApprovePath(pathname) ? "approve" : "decide";

// The page that shows one request, and its call for the text (ADR 0012).
const isApprovePath = (pathname: string) => pathname === "/approve/show" || Object.hasOwn(APPROVE_FILES, pathname);
const PAGE_FILES = { ...SETUP_FILES, ...APPROVE_FILES };

// What was signed, and the signature. ntfy's buttons have it in their address.
// The page on the phone sends it in a header, "Authorization: Signed ...",
// because an address can be kept somewhere, and because Chrome does not let
// another site send this header. So each kind counts only where it belongs: a
// setup named in an address is ignored, and the header always names one.
function signedParams(request: Request): URLSearchParams {
  const signed = /^Signed (\S+)$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  const params = new URLSearchParams(signed ?? new URL(request.url).search);
  if (signed === undefined) params.delete("setup");
  else if (!params.has("setup")) params.set("setup", "");
  return params;
}

const commitOf = (env: Env) => env.GATE_COMMIT || "unknown";

// The Durable Object: the only copy of the requests and the audit log. It is
// not on the internet; only the Worker below can call it.
export class Gate {
  private store: ApprovalStore;
  private config: ReturnType<typeof readConfig>;
  private ownerId: string;
  private commit: string;
  private setups: PhoneSetups;
  private mergeSettings: ReturnType<typeof mergeSettingsOf>;
  protected pushLimitMs = 10_000; // for the push service's answer. The tests use less
  protected mergeTimes = MERGE_TIMES;

  constructor(private state: { storage: DurableStorage; waitUntil(work: Promise<unknown>): void }, env: Env) {
    // The Worker checks this too. The object must not rely on its caller.
    this.config = readConfig(env);
    this.mergeSettings = mergeSettingsOf(env, this.config);
    this.ownerId = env.OWNER_ID ?? "owner";
    this.commit = commitOf(env);
    const db = openDurableDatabase(state.storage, this.ownerId, env.OWNER_NAME ?? "Owner");
    this.store = new ApprovalStore(db);
    this.setups = new PhoneSetups(db, this.config);
  }

  async fetch(request: Request): Promise<Response> {
    const { protocol, pathname } = new URL(request.url);
    // The constructor has opened the database, so answering at all is the news.
    if (pathname === "/health") return new Response(this.commit);
    const { webhookSecret, requestCredential, spendCredential, ownerCredential } = this.config;
    const place = placeOf(pathname);
    if ((place === "setup" || place === "approve") && ownerCredential === undefined) return new Response("not found", { status: 404 });
    if (protocol !== "https:") return this.refuseInsecure(request, place);
    if (place !== "decide" && place !== "approve") {
      const no = this.refuseCaller(request, place, { mcp: requestCredential, spend: spendCredential, setup: ownerCredential! }[place]);
      if (no) return no;
      const body = await readBody(request);
      if ("problem" in body) {
        this.store.countRefusal(place, body.problem);
        return body.problem === "too_large"
          ? new Response("request is too large", { status: 413 })
          : new Response("could not read the request", { status: 400 });
      }
      if (place === "mcp") return this.mcp(request, body.text);
      if (place === "spend") return this.spend(body.text);
      return handleSetup(pathname, body.text, {
        setups: this.setups,
        channel: this.config.ntfy ? "ntfy" : "chrome",
        from: this.config.publicBaseUrl,
        limitMs: this.pushLimitMs,
        keepRunning: (work) => this.state.waitUntil(work),
        refuse: (reason) => this.store.countRefusal(place, reason),
      });
    }
    if (request.method !== "POST") return new Response("not found", { status: 404 });
    const params = signedParams(request);
    // Once the owner has chosen Chrome, ntfy's links stop working (ADR 0009).
    const isActive = (setup: string | undefined) => setup === undefined ? this.config.ntfy !== null : this.setups.active()?.id === setup;
    const { status, message } = place === "approve"
      ? handleView(this.store, webhookSecret, params, isActive)
      : handleDecision(this.store, webhookSecret, params, this.ownerId, isActive);
    if (place === "decide" && status === 200) return new Response(message + await this.mergeIfApproved(params.get("request")!));
    // 400 and 403 mean there was no valid signature. Anyone who has one is
    // always told what happened.
    return status === 400 || status === 403 ? this.refuseStranger(place, message, status) : new Response(message, { status });
  }

  // The one place that begins a merge: right after an answer was recorded, which
  // happens once for a request. The phone waits for the result. If it is gone,
  // the merge is still finished and logged.
  private async mergeIfApproved(id: string): Promise<string> {
    const request = this.store.get(id)!;
    if (request.status !== "approved" || !this.store.mergeFacts(id)) return "";
    const work = new Merger(this.mergeSettings, this.mergeTimes).merge(this.store, request);
    this.state.waitUntil(work);
    await work;
    return `\n${describeMerge(this.store.mergeState(this.store.get(id)!)!)}`;
  }

  // The answer to a caller who proved nothing. After too many in a day they all
  // get 429. A good credential or signature never comes here, so a stranger's
  // flood cannot lock out the owner, the agent, or the executor (ADR 0007).
  private refuseStranger(place: string, message: string, status: number, headers?: Record<string, string>): Response {
    return this.store.isFlooded(place)
      ? new Response("too many refused requests", { status: 429 })
      : new Response(message, { status, headers });
  }

  // Whether this is any caller's working credential, whichever door it opens.
  private isCredential(given: string): boolean {
    const { requestCredential, spendCredential, ownerCredential } = this.config;
    return [requestCredential, spendCredential, ownerCredential].some((known) => known !== undefined && same(given, known));
  }

  // Anyone on the way can read what is sent without HTTPS. If that included a
  // working credential, the log says so, because the owner must replace it.
  private refuseInsecure(request: Request, place: string): Response {
    this.store.countRefusal(place, this.isCredential(bearer(request)) ? "exposed_credential" : "not_https");
    // A decision names its request, so the request's log says so.
    const id = place === "decide" || place === "approve" ? signedParams(request).get("request") : null;
    if (id) this.store.noteRefusal(id, "rejected", "not_https");
    return this.refuseStranger(place, "use HTTPS", 403);
  }

  // Runs before anything in the request body is read. The caller always gets
  // the same answer; only the log says what was wrong.
  private refuseCaller(request: Request, place: string, expected: string): Response | null {
    const given = bearer(request);
    if (!same(given, expected)) {
      this.store.countRefusal(place,
        !request.headers.has("Authorization") ? "missing_credential" : this.isCredential(given) ? "other_credential" : "wrong_credential");
      return this.refuseStranger(place, "missing or wrong credential", 401, { "WWW-Authenticate": "Bearer" });
    }
    if (request.method === "POST") return null;
    this.store.countRefusal(place, "wrong_method");
    return new Response("use POST", { status: 405, headers: { Allow: "POST" } });
  }

  // Each request gets its own MCP server, because the gate keeps its state in
  // the database and not in a session.
  private async mcp(request: Request, body: string): Promise<Response> {
    const { ntfy, webhookSecret, publicBaseUrl } = this.config;
    // One way or the other, and never the other when one fails (ADR 0009).
    const notifier = ntfy ? new NtfyNotifier(ntfy) : new ChromeNotifier(this.setups, webhookSecret, publicBaseUrl, this.pushLimitMs);
    const server = createMcpServer(this.store, notifier, console.error,
      this.mergeSettings === null ? null : new Merger(this.mergeSettings, this.mergeTimes));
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

// Whether this version works, for anyone who asks (ADR 0008). It says which
// version is answering even when a setting is missing or wrong. Only the log
// says which setting that is.
async function health(env: Env, url: string): Promise<Response> {
  const commit = commitOf(env);
  let merging: string | undefined; // not there if the owner has not set it up
  const answer = (code: number, status: string) =>
    Response.json({ status, commit, ...(merging && { merging }) }, { status: code, headers: { "Cache-Control": "no-store" } });
  const config = configOf(env);
  if (!config) return answer(503, "not configured");
  const mergeSettings = mergeSettingsOf(env, config);
  if (mergeSettings !== null) merging = mergeSettings === "wrong" ? "off, because a setting is missing or wrong" : "on";
  // Otherwise this address works, but every button on the phone goes elsewhere.
  if (new URL(url).host !== new URL(config.publicBaseUrl).host) {
    console.error("PUBLIC_BASE_URL is not the address that /health was opened at, so the phone's buttons go somewhere else");
    return answer(503, "not at its own address");
  }
  try {
    const running = await (await env.GATE.get(env.GATE.idFromName("gate")).fetch(new Request("https://gate/health"))).text();
    // For up to five minutes after a deploy, the object can still run the old
    // version (ADR 0008).
    return running === commit ? answer(200, "ok") : answer(503, "updating");
  } catch (err) {
    // It did not open, or Cloudflare refused, for example at a daily limit.
    console.error(`the gate's object did not answer: ${(err as Error).message}`);
    return answer(503, "the gate's database is not working");
  }
}

// Shows the result of the database attacks on this version. The caller chooses
// nothing: the object's name comes from the version and the date, and the
// request sent to it holds only the version.
async function attackCheck(env: Env): Promise<Response> {
  const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
  const failed = (result: string) => new Response(JSON.stringify({ result }), { status: 503, headers });
  const commit = env.GATE_COMMIT;
  // Without a name, one version's result could be shown for another.
  if (!commit) return failed("this version does not know its commit");
  const name = `${commit} ${new Date().toISOString().slice(0, 10)}`;
  try {
    const result = await env.ATTACK_CHECK.get(env.ATTACK_CHECK.idFromName(name))
      .fetch(new Request("https://attack-check/", { headers: { "Gate-Commit": commit } }));
    return new Response(result.body, { status: result.status, headers });
  } catch (err) {
    console.error(`the attack check did not run: ${(err as Error).message}`);
    return failed("the attack check did not run");
  }
}

function configOf(env: Env): ReturnType<typeof readConfig> | null {
  try {
    return readConfig(env);
  } catch (err) {
    console.error(`${(err as Error).message}. Refusing everything.`);
    return null;
  }
}

// A wrong setting for merging stops only that. The log names the setting.
function mergeSettingsOf(env: Env, { ntfy }: ReturnType<typeof readConfig>) {
  try {
    return readMergeSettings(env, ntfy === null);
  } catch (err) {
    console.error(`${(err as Error).message}. Refusing every merge.`);
    return "wrong";
  }
}

// The pages for the phone: setting it up (ADR 0011), and answering a request
// (ADR 0012). Their files hold nothing secret, so anyone may read them.
// Everything else, and anything without HTTPS, goes to the object, which checks
// the credential or signature and counts refusals.
async function page(request: Request, env: Env): Promise<Response> {
  const { protocol, pathname } = new URL(request.url);
  const file = PAGE_FILES[pathname];
  if (file && protocol === "https:") {
    return request.method === "GET"
      ? pageResponse(file.body, { headers: { "Content-Type": file.type } })
      : pageResponse("not found", { status: 404 });
  }
  const answer = await env.GATE.get(env.GATE.idFromName("gate")).fetch(request);
  return pageResponse(answer.body, answer);
}

// The Worker: what the internet reaches. It passes on the known addresses, and
// the object above checks for HTTPS and the signature or credential, because
// only the object can log a refusal.
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    // These two need no credential: they take no input and change nothing real.
    if (request.method === "GET" && pathname === "/health") return health(env, request.url);
    if (request.method === "GET" && pathname === "/attack-check") return attackCheck(env);

    const config = configOf(env);
    if (!config) return new Response("gate is not configured", { status: 503 });
    if ((isSetupPath(pathname) || isApprovePath(pathname)) && config.ownerCredential !== undefined) return page(request, env);
    if (!PATHS.includes(pathname) || (pathname === "/decide" && request.method !== "POST")) {
      return new Response("not found", { status: 404 });
    }
    return env.GATE.get(env.GATE.idFromName("gate")).fetch(request);
  },
};
