import type { TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A stand-in for GitHub's API, with a real git repository behind it, so that a
// merge here is a merge that git itself accepts. It follows GitHub's
// documentation for the calls that the gate makes, and knows no others.

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
export const APP_KEY = privateKey.export({ type: "pkcs1", format: "pem" }) as string; // the format GitHub gives
export const APP_ID = "Iv23liTestTestTest";
export const EMAIL = "owner@example.com";
const ACTIONS = 15368;
// The settings for merging in the repository that both stand-ins have.
export const MERGE = { GITHUB_APP_ID: APP_ID, GITHUB_APP_PRIVATE_KEY: APP_KEY, MERGE_REPOS: "Owner-1/My.repo: test", MERGE_NAME: "The Owner", MERGE_EMAIL: EMAIL };

// The small stand-in, for tests that are not about GitHub: every pull request has
// the newest commit HEAD and is ready, and every merge works.
export const HEAD = "a".repeat(40);
export async function readyGitHub(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  const [main, trial, merge] = ["1", "2", "3"].map((digit) => digit.repeat(40));
  const pull = /\/pulls\/(\d+)$/.exec(pathname)?.[1];
  const commit = (sha: string) => ({ sha, tree: { sha: main }, parents: [{ sha: main }, { sha: HEAD }] });
  if (pathname.endsWith("/installation")) return Response.json({ id: 1 });
  if (pathname.endsWith("/access_tokens")) return Response.json({ token: "t" }, { status: 201 });
  if (pull) return Response.json({ number: Number(pull), title: "A title", state: "open", draft: false, merged: false, changed_files: 1, mergeable: true,
    merge_commit_sha: trial, head: { sha: HEAD, repo: { id: 1 } }, base: { ref: "main", repo: { id: 1 } } });
  if (pathname.endsWith("/check-runs")) return Response.json({ total_count: 1,
    check_runs: [{ id: 1, name: "test", head_sha: HEAD, status: "completed", conclusion: "success", app: { id: ACTIONS } }] });
  if (pathname.includes("/compare/")) return Response.json({ status: "diverged" });
  if (request.method === "POST") return Response.json(commit(merge), { status: 201 });
  if (request.method === "PATCH") return Response.json({ object: { sha: merge } });
  return Response.json(pathname.endsWith("/ref/heads/main") ? { object: { sha: main } } : commit(trial));
}

interface Pull { branch: string; title: string; state: string; draft: boolean; base: string; fork: boolean; conflict: boolean; files: number; stale?: boolean; trial?: { main: string; head: string; id: string } }
export interface Run { name: string; head_sha: string; id?: number; status?: string; conclusion?: string | null; app?: { id: number } }
interface Call { method: string; path: string; body: any }

export function fakeGitHub(t: TestContext, { name = "Owner-1/My.repo", format = "sha256" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fake-github-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (args: string[], who: { name?: string; email?: string } = {}, input = "") => execFileSync("git", args, {
    cwd: dir, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...Object.fromEntries(["AUTHOR", "COMMITTER"].flatMap((role) =>
      [[`GIT_${role}_NAME`, who.name ?? "Owner"], [`GIT_${role}_EMAIL`, who.email ?? EMAIL]])) },
  }).trim();
  git(["init", "-q", "--bare", `--object-format=${format}`, "-b", "main"]);
  let files = 0;
  // Adds a commit with one new file to a branch, as a push would.
  const push = (branch: string, from = branch, email = EMAIL): string => {
    const parent = git(["for-each-ref", "--format=%(objectname)", `refs/heads/${from}`]);
    const blob = git(["hash-object", "-w", "--stdin"], {}, `${files}`);
    const tree = parent ? git(["ls-tree", parent]) + "\n" : "";
    const id = git(["commit-tree", git(["mktree"], {}, `${tree}100644 blob ${blob}\tfile${++files}\n`), "-m", "change", ...(parent ? ["-p", parent] : [])], { email });
    git(["update-ref", `refs/heads/${branch}`, id]);
    return id;
  };
  push("main");

  const pulls = new Map<number, Pull>();
  const runs: Run[] = [];
  const tokens = new Map<string, Record<string, string>>();
  const calls: Call[] = [];
  let id = 0;
  const main = () => git(["rev-parse", "refs/heads/main"]);
  const passed = (head_sha: string, name = "test") => { runs.push({ name, head_sha }); };
  // Every push adds a file of its own, so the files of both sides are the merge.
  // `git merge-tree` could do this too, but not in an older git.
  const mergedTree = (head: string) => git(["mktree"], {}, [...new Set(["main", head].flatMap((side) => git(["ls-tree", side]).split("\n")))].join("\n") + "\n");
  const trialOf = (head: string) => git(["commit-tree", mergedTree(head), "-p", "main", "-p", head, "-m", "trial"], { email: "noreply@github.com" });

  const github = {
    name, pulls, runs, calls, push, git, main, passed,
    // Answers in place of GitHub, or after GitHub did what was asked.
    before: undefined as undefined | ((call: Call) => Promise<Response | void> | Response | void),
    after: undefined as undefined | ((call: Call) => Promise<Response | void> | Response | void),
    installed: true,
    open: (number: number, change: Partial<Pull> = {}): string => {
      const branch = `task-${number}`;
      const head = push(branch, "main");
      pulls.set(number, { branch, title: "A title", state: "open", draft: false, base: "main", fork: false, conflict: false, files: 1, ...change });
      passed(head);
      return head;
    },
    changes: () => calls.filter(({ method, path }) => method !== "GET" && !path.endsWith("/access_tokens")),
    answer: async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      const text = await request.text();
      const call = { method: request.method, path: url.pathname, body: text ? JSON.parse(text) : undefined };
      calls.push(call);
      const early = await github.before?.(call);
      if (early) return early;
      const answer = handle(call, url.searchParams, request.headers.get("Authorization") ?? "", request.headers.get("User-Agent"));
      return await github.after?.(call) || answer;
    },
  };

  // GitHub's error text is not the gate's to repeat.
  const no = (status: number) => Response.json({ message: "github-error-text" }, { status });

  function handle({ method, path, body }: Call, query: URLSearchParams, authorization: string, agent: string | null): Response {
    if (!agent) return no(403);
    const token = authorization.replace(/^Bearer /, "");
    if (path.toLowerCase() === `/repos/${name}/installation`.toLowerCase() || path === "/app/installations/77/access_tokens") {
      const [head, claims, signature] = token.split(".");
      const { iss, iat, exp } = JSON.parse(Buffer.from(claims ?? "", "base64url").toString() || "{}");
      const now = Date.now() / 1000;
      if (iss !== APP_ID || !(iat <= now && exp > now && exp <= now + 600)
        || !verify("RSA-SHA256", Buffer.from(`${head}.${claims}`), publicKey, Buffer.from(signature, "base64url"))) return no(401);
      if (!github.installed) return no(404);
      if (method === "GET") return Response.json({ id: 77 });
      if (body.repositories.length !== 1 || body.repositories[0].toLowerCase() !== name.split("/")[1].toLowerCase()) return no(422);
      const made = `ghs_secret-token-${++id}`;
      tokens.set(made, body.permissions);
      return Response.json({ token: made }, { status: 201 });
    }
    const allowed = tokens.get(token);
    if (!allowed) return no(401);
    // Capitals in a name make no difference to GitHub.
    const inside = path.toLowerCase().startsWith(`/repos/${name}/`.toLowerCase()) ? path.slice(`/repos/${name}`.length) : "";
    const [, pull] = /^\/pulls\/(\d+)$/.exec(inside) ?? [];
    if (method === "GET" && pull && allowed.pull_requests) {
      const found = pulls.get(Number(pull));
      if (!found) return no(404);
      const { branch, title, state, draft, base, fork, conflict } = found;
      const old = found.trial;
      const head = git(["rev-parse", `refs/heads/${branch}`]);
      // As GitHub does: the first look starts the trial merge, a later one has it.
      // It can also still show the one for an older main.
      const fresh = found.trial?.head === head && (found.trial.main === main() || found.stale === true);
      found.stale = false;
      if (!fresh && !conflict) found.trial = { main: main(), head, id: trialOf(head) };
      return Response.json({
        number: Number(pull), title, state, draft, merged: state === "merged", changed_files: found.files,
        mergeable: conflict ? false : fresh ? true : null, merge_commit_sha: fresh ? old!.id : null,
        head: { sha: head, repo: { id: fork ? 2 : 1 } }, base: { ref: base, repo: { id: 1 } },
      });
    }
    if (method === "GET" && inside === "/git/ref/heads/main" && allowed.contents) return Response.json({ object: { sha: main() } });
    const [, checked] = /^\/commits\/(\w+)\/check-runs$/.exec(inside) ?? [];
    if (method === "GET" && checked && allowed.checks) {
      const found = runs.map((run, at) => ({ id: at + 1, status: "completed", conclusion: "success", app: { id: ACTIONS }, ...run }))
        // Takes no notice of app_id, so the gate must look at the answer itself.
        .filter((run) => run.head_sha === checked && run.name === query.get("check_name"));
      return Response.json({ total_count: found.length, check_runs: found.slice(0, Number(query.get("per_page"))) });
    }
    const [, commit] = /^\/git\/commits\/(\w+)$/.exec(inside) ?? [];
    const show = (id: string) => {
      const [tree, parents] = git(["log", "-1", "--format=%T%n%P", id]).split("\n");
      return { sha: id, tree: { sha: tree }, parents: (parents ? parents.split(" ") : []).map((sha) => ({ sha })) };
    };
    if (method === "GET" && commit && allowed.contents) return Response.json(show(commit));
    const [, compared] = /^\/compare\/(\w+)\.\.\.\w+$/.exec(inside) ?? [];
    if (method === "GET" && compared && allowed.contents) {
      const [behind, ahead] = git(["rev-list", "--left-right", "--count", inside.slice("/compare/".length)]).split("\t").map(Number);
      return Response.json({ status: ahead && behind ? "diverged" : ahead ? "ahead" : behind ? "behind" : "identical" });
    }
    if (method === "POST" && inside === "/git/commits" && allowed.contents === "write") {
      if (JSON.stringify(body.author) !== JSON.stringify(body.committer)) return no(422);
      return Response.json(show(git(["commit-tree", body.tree, ...body.parents.flatMap((p: string) => ["-p", p]), "-F", "-"], body.author, body.message)), { status: 201 });
    }
    if (method === "PATCH" && inside === "/git/refs/heads/main" && allowed.contents === "write") {
      const follows = git(["rev-list", "--count", `${body.sha}..main`]) === "0";
      if (!follows || body.force !== false) return no(422);
      git(["update-ref", "refs/heads/main", body.sha]);
      return Response.json({ object: { sha: main() } });
    }
    return no(404);
  }
  return github;
}
