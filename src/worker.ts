import { ApprovalStore } from "./approvals.js";
import { openDurableDatabase, type DurableStorage } from "./durable-db.js";
import { isValidSecret } from "./sign.js";
import { handleDecision } from "./webhook.js";

export interface Env {
  GATE: { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } };
  WEBHOOK_SECRET?: string;
  OWNER_ID?: string;
  OWNER_NAME?: string;
}

// The Durable Object: the only copy of the requests and the audit log. It is
// not on the internet; only the Worker below can call it.
export class Gate {
  private store: ApprovalStore;
  private secret: string;
  private ownerId: string;

  constructor(state: { storage: DurableStorage }, env: Env) {
    // The Worker checks this too. The object must not rely on its caller.
    if (!isValidSecret(env.WEBHOOK_SECRET)) throw new Error("WEBHOOK_SECRET must be set and at least 32 characters");
    this.secret = env.WEBHOOK_SECRET;
    this.ownerId = env.OWNER_ID ?? "owner";
    this.store = new ApprovalStore(openDurableDatabase(state.storage, this.ownerId, env.OWNER_NAME ?? "Owner"));
  }

  async fetch(request: Request): Promise<Response> {
    const { searchParams } = new URL(request.url);
    const { status, message } = handleDecision(this.store, this.secret, searchParams, this.ownerId);
    return new Response(message, { status });
  }
}

// The Worker: what the internet reaches. It only accepts the phone's signed
// decisions. Asking, checking, and spending need credentials first (task 2.3).
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!isValidSecret(env.WEBHOOK_SECRET)) {
      console.error("WEBHOOK_SECRET must be set and at least 32 characters. Refusing everything.");
      return new Response("gate is not configured", { status: 503 });
    }
    if (request.method !== "POST" || new URL(request.url).pathname !== "/decide") {
      return new Response("not found", { status: 404 });
    }
    return env.GATE.get(env.GATE.idFromName("gate")).fetch(request);
  },
};
