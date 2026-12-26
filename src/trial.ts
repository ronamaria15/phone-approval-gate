import { z } from "zod";
import { withTimeLimit } from "./time-limit.js";
import { TRIAL_FILES } from "./trial-page.js";

// One test alert through Chrome (ADR 0010). Task 2.5d replaces all of this.

export const TRIAL_CALLS = ["/trial/send", "/trial/result"];
export const isTrialPath = (pathname: string) => TRIAL_CALLS.includes(pathname) || Object.hasOwn(TRIAL_FILES, pathname);

// The phone supplies the address, so the gate sends only to hosts it knows.
// Google documents this one (ADR 0009). Add another only with a source.
const PUSH_HOSTS = ["fcm.googleapis.com"];

export const TRIAL_TIMES = {
  delay: 20_000,  // time to turn the screen off
  limit: 10_000,  // for the push service's answer
  keep: 600_000,  // how long the page can still ask for that answer
};

const Subscription = z.object({
  endpoint: z.url(),
  // Exact shapes, because both go into a header.
  token: z.string().regex(/^[-\w]+\.[-\w]+\.[-\w]+$/),
  key: z.string().regex(/^[-\w]+$/),
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function trialResponse(body: BodyInit | null, init: ResponseInit): Response {
  const headers = new Headers(init.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Content-Security-Policy",
    "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  return new Response(body, { status: init.status, headers });
}

// Kept in memory only, so the push address is never stored.
export class TrialAlert {
  private result: { waiting: boolean; message: string; at?: number } | null = null;

  // Cloudflare keeps the object running until `work` ends, for up to 15
  // minutes, even when the page that asked is gone.
  constructor(private keepRunning: (work: Promise<unknown>) => void) {}

  last(): Response {
    return Response.json(this.result ?? {
      waiting: false,
      message: "The gate has no result. It keeps one for about 10 minutes, and forgets it if it restarts.",
    });
  }

  send(body: string, times: typeof TRIAL_TIMES, refuse: (reason: string) => void): Response {
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      json = null;
    }
    const { data } = Subscription.safeParse(json);
    if (!data) {
      refuse("bad_request");
      return new Response("bad request", { status: 400 });
    }
    const url = new URL(data.endpoint);
    if (url.protocol !== "https:" || !PUSH_HOSTS.includes(url.host) || url.username || url.password) {
      refuse("push_host_not_allowed");
      return new Response("the gate does not send to this push host", { status: 400 });
    }
    if (this.result?.waiting) {
      refuse("already_waiting");
      return new Response("an alert is already on its way", { status: 409 });
    }
    const mine = this.result = {
      waiting: true,
      message: `Turn the screen off now. The alert goes out ${times.delay / 1000} seconds after the gate got the request.`,
    };
    this.keepRunning((async () => {
      await sleep(times.delay);
      const message = await push(url, data.token, data.key, times.limit);
      console.error(`trial alert: ${message}`);
      const done = this.result = { waiting: false, message, at: Date.now() };
      // Without this wait the object could be removed after 10 idle seconds,
      // and a phone that slept longer would never learn the answer.
      await sleep(times.keep);
      if (this.result === done) this.result = null;
    })());
    return Response.json(mine, { status: 202 });
  }
}

// An empty push, so there is nothing to encrypt. Returns what happened, and
// never the address or anything the push service wrote.
async function push(url: URL, token: string, key: string, limitMs: number): Promise<string> {
  try {
    const { ok, status } = await withTimeLimit(limitMs, (signal) => fetch(url, {
      method: "POST",
      headers: {
        Authorization: `vapid t=${token}, k=${key}`,
        Urgency: "high",
        TTL: "3600", // an hour, so that a late alert is seen as late and not as lost
      },
      redirect: "manual",
      signal,
    }));
    return `${url.host} ${ok ? "accepted" : "refused"} the alert (status ${status}).`;
  } catch (err) {
    return `No answer from ${url.host} (${(err as Error).name}). The alert may still arrive.`;
  }
}
