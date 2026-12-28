import type { ApprovalRequest } from "./approvals.js";
import type { PhoneSetups } from "./phone-setups.js";
import { encryptPush, sendPush } from "./push.js";
import { signDecision, signView } from "./sign.js";

// What the alert carries, encrypted. It says nothing about the action. The page
// uses `view` to fetch that, and `approved` or `denied` to answer (ADR 0012).
export interface AlertData {
  request: string;
  expires: number;
  setup: string;
  view: string;
  approved: string;
  denied: string;
}

export interface Notifier {
  // Without an error, the push was accepted. `setup` is the phone setup it was
  // for. If this throws, callers show and log just the error's name, because its
  // message could hold a secret.
  notify(request: ApprovalRequest): Promise<{ setup?: string; error?: string }>;
}

// Tells the owner's phone, through Chrome, that a request is waiting.
export class ChromeNotifier implements Notifier {
  constructor(private setups: PhoneSetups, private secret: string, private from: string, private limitMs: number) {}

  // Every error is one of these fixed texts, with at most a status number.
  async notify({ id, expiresAt }: ApprovalRequest): Promise<{ setup?: string; error?: string }> {
    const key = await this.setups.pushKey();
    const phone = this.setups.active();
    if (!phone) return { error: "no phone is set up" };
    const sign = (decision: string) => signDecision(this.secret, id, decision, expiresAt, phone.id);
    const data: AlertData = {
      request: id, expires: expiresAt, setup: phone.id,
      view: signView(this.secret, id, expiresAt, phone.id), approved: sign("approved"), denied: sign("denied"),
    };
    const { accepted, status, error } = await sendPush(phone.endpoint, key, this.from, this.limitMs, {
      body: encryptPush(phone, JSON.stringify(data)),
      ttlSeconds: Math.max(0, Math.floor((expiresAt - Date.now()) / 1000)), // none arrives after the request expired
    });
    if (accepted) return { setup: phone.id };
    return {
      setup: phone.id,
      error: status !== undefined ? `the push service answered ${status}`
        : error === "TimeoutError" ? "the push service did not answer in time"
        : error === "not sent" ? "the gate does not send to this push host"
        : "the push service could not be reached",
    };
  }
}
