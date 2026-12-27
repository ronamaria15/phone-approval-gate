import type { NtfyConfig } from "./notify.js";

export interface WorkerSettings {
  WEBHOOK_SECRET?: string;
  REQUEST_CREDENTIAL?: string;
  SPEND_CREDENTIAL?: string;
  OWNER_CREDENTIAL?: string;
  ALERTS?: string;
  NTFY_TOPIC?: string;
  NTFY_TOKEN?: string;
  NTFY_SERVER?: string;
  PUBLIC_BASE_URL?: string;
  // For merging. merge.ts reads these, because without them, or with a wrong
  // one, everything else still works (ADR 0014).
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  MERGE_REPOS?: string;
  MERGE_NAME?: string;
  MERGE_EMAIL?: string;
}

// No spaces or line breaks: a header would drop them, so two secrets that look
// different here could be the same when used.
export function isValidCredential(value: string | undefined): value is string {
  return value !== undefined && /^[\x21-\x7e]{32,}$/.test(value);
}

// Exactly "https://host" (a final slash is fine), or an error naming the setting.
export function httpsOrigin(name: string, value: string | undefined): string {
  const url = value !== undefined && URL.canParse(value) ? new URL(value) : null;
  if (url?.protocol !== "https:" || url.href !== `${url.origin}/`) {
    throw new Error(`${name} must be an address like https://gate.example, with nothing after it`);
  }
  return url.origin;
}

// Reads the hosted gate's settings, or throws. Errors name a setting and never
// show its value.
export function readConfig(env: WorkerSettings) {
  const secret = (name: "WEBHOOK_SECRET" | "REQUEST_CREDENTIAL" | "SPEND_CREDENTIAL" | "OWNER_CREDENTIAL" | "NTFY_TOPIC" | "NTFY_TOKEN") => {
    const value = env[name];
    if (!isValidCredential(value)) throw new Error(`${name} must be set, with at least 32 characters and no spaces`);
    return value;
  };
  const webhookSecret = secret("WEBHOOK_SECRET");
  const requestCredential = secret("REQUEST_CREDENTIAL");
  const spendCredential = secret("SPEND_CREDENTIAL");
  // Which way alerts go (ADR 0009). There is no second choice if that way fails.
  // A phone's keyboard likes to add a capital letter or a space.
  const alerts = env.ALERTS === undefined ? "ntfy" : env.ALERTS.trim().toLowerCase();
  if (alerts !== "ntfy" && alerts !== "chrome") throw new Error("ALERTS must be chrome or ntfy, or not be there at all");
  // Without it, only the pages for a phone are closed, unless alerts need them.
  const ownerCredential = env.OWNER_CREDENTIAL === undefined ? undefined : secret("OWNER_CREDENTIAL");
  if (alerts === "chrome" && ownerCredential === undefined) throw new Error("ALERTS is chrome, so OWNER_CREDENTIAL must be set too");
  // Messages to ntfy hold working Approve links, so whoever knows the
  // topic can approve. It is a secret like the others.
  const topic = alerts === "chrome" && env.NTFY_TOPIC === undefined ? undefined : secret("NTFY_TOPIC");
  if (topic !== undefined && !/^[-_A-Za-z0-9]{1,64}$/.test(topic)) {
    throw new Error("NTFY_TOPIC must have only letters, digits, - and _, and at most 64 characters, or ntfy refuses it");
  }
  const token = env.NTFY_TOKEN === undefined ? undefined : secret("NTFY_TOKEN");

  const all = [webhookSecret, requestCredential, spendCredential, ownerCredential, topic, token].filter((value) => value !== undefined);
  if (new Set(all).size !== all.length) {
    throw new Error("WEBHOOK_SECRET, REQUEST_CREDENTIAL, SPEND_CREDENTIAL, OWNER_CREDENTIAL, NTFY_TOPIC, and NTFY_TOKEN must all be different");
  }
  const publicBaseUrl = httpsOrigin("PUBLIC_BASE_URL", env.PUBLIC_BASE_URL);
  const server = httpsOrigin("NTFY_SERVER", env.NTFY_SERVER ?? "https://ntfy.sh");
  // Null means that alerts go through Chrome, and then nothing here can reach ntfy.
  const ntfy: NtfyConfig | null = alerts === "chrome" ? null : { server, topic: topic!, token, publicBaseUrl, secret: webhookSecret };
  return { webhookSecret, requestCredential, spendCredential, ownerCredential, publicBaseUrl, ntfy };
}
