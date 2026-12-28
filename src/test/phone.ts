import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { createDecipheriv, createECDH, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { runInNewContext } from "node:vm";
import { hashAction, type Action, type ApprovalRequest } from "../approvals.js";
import type { AlertData } from "../chrome-notify.js";
import { signDecision, signView } from "../sign.js";
import { HEAD, MERGE, readyGitHub } from "./fake-github.js";
import { CONFIG, OWNER_CREDENTIAL, REQUEST_CREDENTIAL, SECRET, simulate } from "./simulator.js";

// The gate, and a stand-in for the owner's phone.
export const GATE = "https://gate.example";
export const action: Action = { type: "merge_pr", target: "Owner-1/My.repo#1", params: { commit: HEAD }, summary: "Please merge" };
// What the gate answers to Approve, if the merge works.
export const MERGED = "recorded: approved\nMERGED into main.";

type Asked = Pick<ApprovalRequest, "id" | "expiresAt">;
type Decision = "approved" | "denied";

// The header that the approval page sends when the owner presses a button.
export const pressHeader = (request: Asked, setup: string, decision: Decision = "approved", key = SECRET) => ({
  Authorization: `Signed ${new URLSearchParams({ request: request.id, decision, expires: String(request.expiresAt), setup, sig: signDecision(key, request.id, decision, request.expiresAt, setup) })}`,
});

// What the gate signed for ntfy's buttons until ADR 0017: a text that names no
// phone setup. Written out here, because the gate cannot make one any more.
export const oldSignature = ({ id, expiresAt }: Asked, decision: Decision = "approved") =>
  createHmac("sha256", SECRET).update(`${id}|${decision}|${expiresAt}`).digest("hex");
export const oldLink = (request: Asked, decision: Decision = "approved") =>
  `/decide?${new URLSearchParams({ request: request.id, decision, expires: String(request.expiresAt), sig: oldSignature(request, decision) })}`;

interface Push { url: string; headers: Record<string, string>; body: Buffer }
interface Reply { request_id: string; hash: string; notification_sent: boolean; notification_error?: string }

// What a phone's Chrome does with a push, as RFC 8291 and RFC 8188 say.
function decrypt(body: Buffer, privateKey: Buffer, auth: Buffer): string {
  const [salt, idLength] = [body.subarray(0, 16), body[20]];
  assert.ok(body.readUInt32BE(16) >= body.length - 21 - idLength, "more than one record");
  const theirs = body.subarray(21, 21 + idLength);
  const pair = createECDH("prime256v1");
  pair.setPrivateKey(privateKey);
  const secret = hkdfSync("sha256", pair.computeSecret(theirs), auth, Buffer.concat([Buffer.from("WebPush: info\0"), pair.getPublicKey(), theirs]), 32);
  const derive = (info: string, length: number) => Buffer.from(hkdfSync("sha256", Buffer.from(secret), salt, `Content-Encoding: ${info}\0`, length));
  const decipher = createDecipheriv("aes-128-gcm", derive("aes128gcm", 16), derive("nonce", 12));
  decipher.setAuthTag(body.subarray(-16));
  const text = Buffer.concat([decipher.update(body.subarray(21 + idLength, -16)), decipher.final()]);
  assert.equal(text.at(-1), 2);
  return text.subarray(0, -1).toString();
}

// The gate in the simulator, and the ways to it.
export function start(t: TestContext, { bindings = { ...CONFIG, ...MERGE }, answer = async () => new Response(null, { status: 201 }), github = readyGitHub, dataDir }:
  { bindings?: Record<string, string>; answer?: () => Promise<Response>; github?: (request: Request) => Promise<Response>; dataDir?: string } = {}) {
  const pushes: Push[] = [];
  const keys = createECDH("prime256v1");
  keys.generateKeys();
  const auth = randomBytes(16);
  const { mf, callObject, logs } = simulate("test", {
    bindings,
    dataDir,
    outbound: async (request) => {
      if (request.url.startsWith("https://api.github.com/")) return github(request as unknown as Request);
      const { url, headers } = request as unknown as { url: string; headers: Headers };
      pushes.push({ url, headers: Object.fromEntries(headers), body: Buffer.from(await (request as unknown as Request).arrayBuffer()) });
      return answer();
    },
  });
  t.after(() => mf.dispose());
  const send = async (path: string, headers: Record<string, string> = {}, body?: unknown, method = "POST", origin = GATE) => {
    const res = await mf.dispatchFetch(`${origin}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, text: await res.text(), headers: res.headers };
  };
  const signed = (path: string, fields: Record<string, string | number>, origin = GATE) =>
    send(path, { Authorization: `Signed ${new URLSearchParams(Object.entries(fields).map(([k, v]) => [k, String(v)]))}` }, undefined, "POST", origin);
  let active = "";
  return {
    pushes, logs, send, signed, mf, callObject,
    // A request that no alert was sent for, and a press for it on the active phone.
    create: async (what: Partial<Action> = {}) => (await callObject("/test/create", JSON.stringify({ ...action, ...what }))).json() as Promise<ApprovalRequest>,
    // A request that an older version left, and that the gate cannot carry out.
    old: async (what: Action, id = "old", status = "pending"): Promise<ApprovalRequest> => {
      const text = (value: string) => `'${value.replaceAll("'", "''")}'`;
      const [hash, expiresAt] = [hashAction(what), Date.now() + 60 * 60_000];
      for (const query of [
        `INSERT INTO requests VALUES (${[id, what.type, what.target, JSON.stringify(what.params), what.summary, hash, `key-of-${id}`, status].map(text)}, 1, ${expiresAt}, ${status === "pending" ? "NULL, NULL, NULL" : "2, 'phone', 'owner'"}, NULL)`,
        `INSERT INTO events (request_id, event, at) VALUES (${text(id)}, 'requested', 1)`,
      ]) assert.equal((await callObject("/test/sql", query)).status, 200);
      return { id, action: what, hash, status: status as ApprovalRequest["status"], createdAt: 1, expiresAt };
    },
    // The alert for a request, as the phone that is active now has it.
    alertFor: ({ id, expiresAt }: Asked): AlertData => ({
      request: id, expires: expiresAt, setup: active, view: signView(SECRET, id, expiresAt, active),
      approved: signDecision(SECRET, id, "approved", expiresAt, active), denied: signDecision(SECRET, id, "denied", expiresAt, active),
    }),
    press: async (request: Asked, decision: Decision = "approved", key = SECRET) => {
      assert.ok(active, "no phone is set up");
      return (await send("/decide", pressHeader(request, active, decision, key))).status;
    },
    setUp: async () => {
      const { status, text } = await send("/setup/save", { Authorization: `Bearer ${OWNER_CREDENTIAL}` },
        { endpoint: "https://fcm.googleapis.com/fcm/send/private-address", keys: { p256dh: keys.getPublicKey("base64url"), auth: auth.toString("base64url") } });
      assert.equal(status, 200, text);
      pushes.length = 0; // the test alert
      return active = JSON.parse(text).setups[0].id as string;
    },
    call: async (name: string, args: object): Promise<string> => {
      const { text } = await send("/mcp", { Authorization: `Bearer ${REQUEST_CREDENTIAL}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
      return JSON.parse(text).result.content[0].text;
    },
    // What the agent is told.
    ask: async (what: Partial<Action> = {}, ttl_minutes = 30): Promise<Reply> => {
      const { text } = await send("/mcp", { Authorization: `Bearer ${REQUEST_CREDENTIAL}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "request_approval", arguments: { ...action, ...what, ttl_minutes } } });
      return JSON.parse(JSON.parse(text).result.content[0].text);
    },
    read: (push = pushes.at(-1)!): AlertData => JSON.parse(decrypt(push.body, keys.getPrivateKey(), auth)),
    view: (data: AlertData, change: Record<string, string | number> = {}) =>
      signed("/approve/show", { request: data.request, expires: data.expires, setup: data.setup, sig: data.view, ...change }),
    decide: (data: AlertData, decision: Decision, change: Record<string, string | number> = {}) =>
      signed("/decide", { request: data.request, decision, expires: data.expires, setup: data.setup, sig: data[decision], ...change }),
    sql: async (query: string) => (await callObject("/test/sql", query)).json() as Promise<any[]>,
  };
}

// A stand-in for the phone: its alerts, its pages, and the gate's real service
// worker and page script. The parts that a browser does were also tried by hand
// in Chromium.
export async function phoneOf(gate: ReturnType<typeof start>) {
  const files = await Promise.all(["/setup-worker.js", "/approve.js", "/approve"].map(async (path) => (await gate.send(path, {}, undefined, "GET")).text));
  let shown: { title: string; body: string; data: AlertData; close(): void }[] = [];
  const pages: Page[] = [];
  const network = { answer: null as null | (() => Promise<Response>), addresses: [] as string[] };
  const registration = {
    showNotification: async (title: string, { body, tag, data }: { body: string; tag?: string; data: AlertData }) => {
      shown = shown.filter((alert) => (alert as { tag?: string }).tag !== tag);
      const alert = { title, body, tag, data, close: () => { shown = shown.filter((other) => other !== alert); } };
      shown.push(alert);
    },
    getNotifications: async () => shown,
  };
  const element = (hidden = false): any => ({ textContent: "", hidden, dataset: {}, disabled: false, children: [] as any[],
    replaceChildren(...items: any[]) { this.children = items; }, append(...items: any[]) { this.children.push(...items); } });

  class Page {
    url = `${GATE}/approve`;
    focused = 0;
    private listeners: Record<string, () => void> = {};
    private timers = new Map<number, { at: number; run: () => void }>();
    private passed = 0;
    private now = () => Date.now() + this.passed;
    private listener: any = { onmessage: null, getRegistration: async () => registration };
    closed = 0; // how often the page asked to be closed. Here Chrome never does it
    // The elements that the page really has, hidden as in its file.
    find = Object.fromEntries([...files[2].matchAll(/<[^>]* id="(\w+)"[^>]*>/g)].map(([tag, id]) => [id, element(/ hidden\b/.test(tag))]));
    constructor(private inFront = true) {
      pages.push(this);
      const page = this;
      const listen = (name: string, run: () => void) => { this.listeners[name] = run; };
      let last = 0;
      runInNewContext(files[1], {
        document: { getElementById: (id: string) => this.find[id], createElement: () => element(), addEventListener: listen,
          get visibilityState() { return page.inFront ? "visible" : "hidden"; }, hasFocus: () => this.inFront },
        addEventListener: listen, scrollTo: () => {}, close: () => { this.closed++; },
        // The clock of the phone. It goes on by itself, but its timers run only in pass().
        Date: class extends Date { static now() { return page.now(); } },
        setTimeout: (run: () => void, ms: number) => { this.timers.set(++last, { at: this.now() + ms, run }); return last; },
        clearTimeout: (id: number) => { this.timers.delete(id); },
        navigator: { serviceWorker: this.listener },
        URLSearchParams, AbortSignal,
        fetch: async (path: string, { method, headers }: { method: string; headers: Record<string, string> }) => {
          network.addresses.push(path);
          return network.answer ? network.answer() : gate.mf.dispatchFetch(`${GATE}${path}`, { method, headers });
        },
      });
    }
    // Chrome keeps a message until the page's script has run.
    postMessage(data: unknown) { setImmediate(() => this.listener.onmessage({ data: structuredClone(data) })); }
    async focus() { this.focused++; if (!this.inFront) this.bring(true); }
    // The owner, or another site, covers this page or brings it back.
    bring(inFront: boolean) {
      this.inFront = inFront;
      this.listeners.visibilitychange?.();
      this.listeners[inFront ? "focus" : "blur"]?.();
    }
    sleep(ms: number) { this.passed += ms; }
    pass(ms: number) {
      this.sleep(ms);
      for (const [id, { at, run }] of [...this.timers]) if (at <= this.now() && this.timers.delete(id)) run();
    }
    get ready() { return !this.find.approved.disabled && !this.find.denied.disabled; }
    // What an owner does, who looks before pressing.
    async press(decision: "approved" | "denied") {
      this.pass(1000);
      assert.equal(this.find[decision].disabled, false);
      await this.find[decision].onclick();
    }
    get status() { return this.find.status.textContent as string; }
    // The result as the owner sees it at a glance: its color and its words.
    get verdict() { return `${this.find.card.dataset.kind}: ${this.find.title.textContent}`; }
    get countdown() { return this.find.closing.hidden ? null : this.find.left.textContent as string; }
    // Seconds that go by one after another, as a countdown needs them.
    async seconds(count: number) {
      for (let i = 0; i < count; i++) {
        this.pass(1000);
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
    // The readable part, which only a request that the gate would merge has.
    get pull() {
      const { pull, heading, facts, ask } = this.find;
      return pull.hidden ? null : { heading: heading.textContent as string, facts: facts.children.map((line: any) => line.textContent as string), ask: ask.href as string };
    }
    get text() { return this.find.action.children.map((line: any) => line.textContent).join("\n") as string; }
    async until(pattern: RegExp) {
      for (let i = 0; !pattern.test(this.status); i++) {
        assert.ok(i < 300, `the page never said ${pattern}, but: ${this.status}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  }
  const run: Record<string, (event: any) => void> = {};
  runInNewContext(files[0], { URL, self: {
    addEventListener: (name: string, listener: (event: any) => void) => { run[name] = listener; },
    registration,
    clients: { matchAll: async () => pages, openWindow: async (path: string) => { assert.equal(path, "/approve"); return new Page(); } },
  } });
  const dispatch = async (name: string, event: object) => {
    let work: Promise<unknown> | undefined;
    run[name]({ ...event, waitUntil: (promise: Promise<unknown>) => { work = promise; } });
    await work;
  };
  return {
    pages, network,
    alerts: () => shown,
    close: () => { pages.length = 0; },
    reload: (inFront = true) => { pages.length = 0; return new Page(inFront); },
    receive: (data: AlertData) => dispatch("push", { data: { json: () => JSON.parse(JSON.stringify(data)) } }),
    tap: async (request: string) => {
      await dispatch("notificationclick", { notification: shown.find(({ data }) => data.request === request) });
      return pages.at(-1)!;
    },
  };
}
