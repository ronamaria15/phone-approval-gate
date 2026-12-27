import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { z } from "zod";
import { withTimeLimit } from "./time-limit.js";

// The few calls to GitHub that a merge needs, made as the gate's own GitHub App
// (ADR 0013). It never logs, and never passes on, anything that GitHub wrote in
// an error, because that is not the gate's text and could hold a secret.

const API = "https://api.github.com";
// GitHub's own id for the app "GitHub Actions". Measured on this repository's
// check runs on 2026-12-27. Any other app could report a check with the same name.
const GITHUB_ACTIONS = 15368;

// Why there was no merge, in the gate's own words, so it is safe to show and log.
export class NotMerged extends Error {}

class CallFailed extends NotMerged {
  // Whether GitHub clearly said no. If not, it may still have done what was asked.
  constructor(message: string, readonly refused: boolean) {
    super(message);
  }
}

// A full commit id. Repositories use SHA-1 or, as this one does, SHA-256.
export const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const Id = z.string().regex(COMMIT_ID);

const Pull = z.object({
  number: z.number(),
  state: z.string(),
  merged: z.boolean(),
  draft: z.boolean(),
  title: z.string().max(1000), // GitHub allows less. Anything longer is not shown, so not merged
  changed_files: z.number().int(),
  mergeable: z.boolean().nullable(), // null while GitHub is still working it out
  merge_commit_sha: Id.nullable(),
  head: z.object({ sha: Id, repo: z.object({ id: z.number() }).nullable() }),
  base: z.object({ ref: z.string(), repo: z.object({ id: z.number() }) }),
});
const Ref = z.object({ object: z.object({ sha: Id }) });
const Commit = z.object({ sha: Id, tree: z.object({ sha: Id }), parents: z.array(z.object({ sha: Id })) });
const CheckRuns = z.object({
  total_count: z.number(),
  check_runs: z.array(z.object({
    id: z.number(), name: z.string(), head_sha: Id, status: z.string(), conclusion: z.string().nullable(), app: z.object({ id: z.number() }).nullable(),
  })),
});

export interface App { id: string; key: KeyObject }
export interface Person { name: string; email: string }

// Reads the key file that GitHub gives. A phone may turn its lines into one, or
// add spaces, and then Cloudflare cannot read it, so the lines are made again.
export function readPrivateKey(text: string): KeyObject {
  const [, rsa, body] = /-----\s*BEGIN\s+(RSA\s+)?PRIVATE\s+KEY\s*-----(.*?)-----\s*END\s/s.exec(text) ?? [];
  const lines = body?.replace(/\\[nr]|\s/g, "").match(/.{1,64}/g);
  if (!lines) throw new Error("not a private key");
  const kind = `${rsa ? "RSA " : ""}PRIVATE KEY`;
  const key = createPrivateKey(`-----BEGIN ${kind}-----\n${lines.join("\n")}\n-----END ${kind}-----\n`);
  if (key.asymmetricKeyType !== "rsa") throw new Error("not an RSA key");
  return key;
}

const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

// Shows GitHub that the App is asking. Good for nine minutes. GitHub allows ten,
// and advises a start one minute in the past, in case the clocks differ.
function appToken({ id, key }: App): string {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${base64url({ alg: "RS256", typ: "JWT" })}.${base64url({ iat: now - 60, exp: now + 540, iss: id })}`;
  return `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), key).toString("base64url")}`;
}

// One repository, for one check or one merge.
export class Repository {
  private token = "";
  // `name` is from the gate's settings, never from the agent. No call goes on
  // after `deadline`.
  constructor(private app: App, private name: string, private callMs: number, public deadline: number) {}

  private async call<T>(method: string, path: string, status: number, shape: z.ZodType<T>, body?: object, token = this.token): Promise<T> {
    let answer: { status: number; text: string };
    try {
      answer = await withTimeLimit(Math.max(0, Math.min(this.callMs, this.deadline - Date.now())), async (signal) => {
        const res = await fetch(`${API}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "User-Agent": "phone-agent-gate", // GitHub refuses a call without one
            "X-GitHub-Api-Version": "2022-11-28",
          },
          body: body && JSON.stringify(body),
          redirect: "manual", // the token goes nowhere else
          signal,
        });
        return { status: res.status, text: await res.text() };
      });
    } catch {
      throw new CallFailed("GitHub did not answer", false);
    }
    if (answer.status !== status) {
      throw new CallFailed(`GitHub answered with status ${answer.status}`, answer.status >= 400 && answer.status < 500 && answer.status !== 408);
    }
    try {
      return shape.parse(JSON.parse(answer.text));
    } catch {
      throw new CallFailed("GitHub gave an unexpected answer", false);
    }
  }

  private inRepo<T>(method: string, path: string, status: number, shape: z.ZodType<T>, body?: object): Promise<T> {
    return this.call(method, `/repos/${this.name}${path}`, status, shape, body);
  }

  // Gets a token that lasts an hour, for this repository only, and that can
  // change code only when the gate is about to merge.
  async open(contents: "read" | "write"): Promise<void> {
    const asApp = appToken(this.app);
    const { id } = await this.call("GET", `/repos/${this.name}/installation`, 200, z.object({ id: z.number().int() }), undefined, asApp)
      .catch((err: CallFailed) => { throw err.refused ? new NotMerged(`${err.message}: the App is not installed on this repository, or its id or key is wrong`) : err; });
    const { token } = await this.call("POST", `/app/installations/${id}/access_tokens`, 201, z.object({ token: z.string().min(1) }),
      { repositories: [this.name.split("/")[1]], permissions: { contents, pull_requests: "read", checks: "read" } }, asApp)
      .catch((err: CallFailed) => { throw err.refused ? new NotMerged(`${err.message}: the App may lack a permission`) : err; });
    this.token = token;
  }

  pull(number: number) {
    return this.inRepo("GET", `/pulls/${number}`, 200, Pull);
  }

  async main(): Promise<string> {
    return (await this.inRepo("GET", "/git/ref/heads/main", 200, Ref)).object.sha;
  }

  async commit(id: string): Promise<{ tree: string; parents: string[] }> {
    const { tree, parents } = await this.inRepo("GET", `/git/commits/${id}`, 200, Commit);
    return { tree: tree.sha, parents: parents.map(({ sha }) => sha) };
  }

  // Only a run that GitHub Actions made for exactly this commit counts, and
  // among those only the newest: a check that was run again can fail.
  async requireCheck(commit: string, name: string): Promise<void> {
    const query = new URLSearchParams({ check_name: name, app_id: String(GITHUB_ACTIONS), filter: "all", per_page: "100" });
    const { total_count, check_runs } = await this.inRepo("GET", `/commits/${commit}/check-runs?${query}`, 200, CheckRuns);
    const words = JSON.stringify(name);
    // The newest one could be on a page that the gate did not read.
    if (total_count > check_runs.length) throw new NotMerged(`the check ${words} ran too many times to be sure of the newest result`);
    const [newest] = check_runs.filter((run) => run.name === name && run.head_sha === commit && run.app?.id === GITHUB_ACTIONS).sort((a, b) => b.id - a.id);
    if (!newest) throw new NotMerged(`the check ${words} did not run on this commit`);
    if (newest.status !== "completed") throw new NotMerged(`the check ${words} has not finished`);
    if (newest.conclusion !== "success") throw new NotMerged(`the check ${words} did not pass`);
  }

  // Changes nothing that anyone sees: no branch has this commit yet.
  async createCommit(message: string, tree: string, parents: string[], person: Person): Promise<string> {
    return (await this.inRepo("POST", "/git/commits", 201, Commit, { message, tree, parents, author: person, committer: person })).sha;
  }

  // Without force, GitHub refuses unless the new commit follows the newest one
  // of `main`. "unclear" means that it may have happened.
  async moveMain(to: string): Promise<"moved" | "refused" | "unclear"> {
    try {
      return (await this.inRepo("PATCH", "/git/refs/heads/main", 200, Ref, { sha: to, force: false })).object.sha === to ? "moved" : "unclear";
    } catch (err) {
      return (err as CallFailed).refused ? "refused" : "unclear";
    }
  }

  // `main` is the branch as it is now, or one commit that it had.
  async mainContains(commit: string, main = "main"): Promise<boolean> {
    // The second page has no list of changed files, which can be very long.
    const { status } = await this.inRepo("GET", `/compare/${commit}...${main}?per_page=1&page=2`, 200,
      z.object({ status: z.enum(["ahead", "behind", "identical", "diverged"]) }));
    return status === "ahead" || status === "identical";
  }
}
