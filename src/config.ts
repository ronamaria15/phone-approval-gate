export interface WorkerSettings {
  WEBHOOK_SECRET?: string;
  REQUEST_CREDENTIAL?: string;
  SPEND_CREDENTIAL?: string;
  OWNER_CREDENTIAL?: string;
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
  const secret = (name: "WEBHOOK_SECRET" | "REQUEST_CREDENTIAL" | "SPEND_CREDENTIAL" | "OWNER_CREDENTIAL") => {
    const value = env[name];
    if (!isValidCredential(value)) throw new Error(`${name} must be set, with at least 32 characters and no spaces`);
    return value;
  };
  const secrets = {
    webhookSecret: secret("WEBHOOK_SECRET"),
    requestCredential: secret("REQUEST_CREDENTIAL"),
    spendCredential: secret("SPEND_CREDENTIAL"),
    // Without it no phone can be set up, so nobody could ever approve.
    ownerCredential: secret("OWNER_CREDENTIAL"),
  };
  const all = Object.values(secrets);
  if (new Set(all).size !== all.length) {
    throw new Error("WEBHOOK_SECRET, REQUEST_CREDENTIAL, SPEND_CREDENTIAL, and OWNER_CREDENTIAL must all be different");
  }
  return { ...secrets, publicBaseUrl: httpsOrigin("PUBLIC_BASE_URL", env.PUBLIC_BASE_URL) };
}
