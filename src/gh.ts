import { sh, shOk } from "./sh";
import type { IssueLite, PrLite } from "./types";

export interface CheckState {
  name: string;
  state: string; // SUCCESS | FAILURE | PENDING | ... (CheckRuns normalized by checkStates)
}

/**
 * `gh pr view --json statusCheckRollup` mixes two item shapes (recorded
 * 2026-11-08 from cli/cli, microsoft/vscode and kubernetes/kubernetes PRs):
 *  - StatusContext (commit-status API): {__typename: "StatusContext", context,
 *    state: SUCCESS|PENDING|FAILURE|ERROR|EXPECTED}
 *  - CheckRun (GitHub Actions and every Checks-API app): {__typename:
 *    "CheckRun", name, workflowName, status, conclusion} — NO `state` field
 * The old parse kept only items with a `state`, so every Actions check was
 * dropped: ["*"] read an Actions PR as "no CI" and merged after the grace
 * window whatever its checks said. CheckRuns map onto the StatusContext
 * vocabulary waitChecks judges; an item it cannot read waits (fail closed).
 */
export function checkStates(rollup: unknown): CheckState[] {
  if (!Array.isArray(rollup)) return [];
  return rollup
    .filter((c: any) => c && typeof c === "object")
    .map((c: any) => ({
      name: String(c.name ?? c.workflowName ?? c.context ?? "check"),
      state: typeof c.state === "string" && c.state ? c.state : checkRunState(c.status, c.conclusion),
    }));
}

function checkRunState(status: unknown, conclusion: unknown): string {
  // QUEUED / IN_PROGRESS / WAITING / REQUESTED / PENDING: still running
  if (String(status ?? "").toUpperCase() !== "COMPLETED") return "PENDING";
  const c = String(conclusion ?? "").toUpperCase();
  if (c === "SUCCESS" || c === "NEUTRAL" || c === "SKIPPED") return "SUCCESS";
  // waiting on a human (e.g. a deployment approval): waits like a pending check
  if (c === "ACTION_REQUIRED") return "ACTION_REQUIRED";
  // FAILURE, TIMED_OUT, CANCELLED, STARTUP_FAILURE, STALE, or a conclusion
  // GitHub adds later — TIMED_OUT and STALE match no failure word, so map
  // them explicitly instead of letting them read as settled-and-green
  return "FAILURE";
}

/**
 * `gh api repos/<repo>/actions/workflows` returns
 * `{total_count, workflows: [{id, name, path, state, ...}]}` (recorded
 * 2026-12-03 from scrapline). `total_count` includes disabled workflows, and
 * a disabled workflow never produces a check-run — counting it as CI would
 * fail every lap against a repo whose only workflows are off. Only
 * `state: "active"` workflows can gate a merge. A malformed answer throws so
 * the CI gate fails closed instead of reading it as "no CI".
 */
export function activeWorkflowCount(raw: unknown): number {
  const workflows = (raw as any)?.workflows;
  if (!Array.isArray(workflows)) throw new Error("malformed workflow list");
  return workflows.filter((w: any) => w && w.state === "active").length;
}

const CHECK_FAILED = /FAIL|ERROR|CANCEL/i;
const CHECK_PENDING = /PENDING|QUEUED|IN_PROGRESS|EXPECTED|ACTION_REQUIRED|WAITING/i;

/** The surface tick needs from GitHub — real Gh or a test fake. */
export interface GhApi {
  /** owner/name — fileDiscoveries passes it to `gh label create --repo` */
  readonly repo: string;
  issueList(state: "open" | "all", limit?: number): Promise<IssueLite[]>;
  issueView(n: number): Promise<IssueLite & { state: string }>;
  issueComment(n: number, body: string): Promise<void>;
  /** the PR/issue's comments as {id, body, author login} — the evidence
   *  comment updates its own previous post in place instead of stacking one
   *  per attempt; paginated, so the lookup works past the first page */
  issueComments(n: number): Promise<{ id: number; body: string; login: string }[]>;
  issueCommentUpdate(commentId: number, body: string): Promise<void>;
  issueClose(n: number): Promise<void>;
  issueCreate(title: string, body: string): Promise<number>;
  issueAddLabels(n: number, labels: string[]): Promise<void>;
  prListOpen(): Promise<PrLite[]>;
  prListMerged(limit?: number): Promise<PrLite[]>;
  prCreate(head: string, base: string, title: string, body: string): Promise<number>;
  prClose(n: number): Promise<void>;
  prChecks(n: number): Promise<CheckState[]>;
  /** how many ACTIVE Actions workflows the repo has (disabled workflows never
   *  produce a check-run) — the autodetect CI gate's evidence that "no checks
   *  reported" is a CI-configured repo that has not reported, not a repo with
   *  no CI */
  workflowCount(): Promise<number>;
  prHeadSha(n: number): Promise<string | null>;
  prMerge(n: number, method: "squash" | "merge" | "rebase", deleteBranch: boolean, matchHeadCommit?: string): Promise<void>;
  /** the gh token's own login, or null when it cannot be read */
  viewerLogin(): Promise<string | null>;
}

async function ghJson<T>(repo: string, args: string[]): Promise<T> {
  const res = await sh(["gh", ...args, "--repo", repo]);
  const parsed = JSON.parse(shOk(res, `gh ${args[0]}`));
  return parsed as T;
}

/**
 * `gh --json labels` returns label OBJECTS ({name, id, color, …}); IssueLite
 * promises string[]. Every string comparison against a raw entry — skip_labels,
 * the needs-info gate, discovery prioritization — silently never matched the
 * real CLI shape (observed 2026-11-01: every repo claimed issues in number
 * order because the discovery promotion found no "discovery" among objects).
 * Normalize at the boundary so the type tells the truth; tolerate strings for
 * test fakes.
 */
export function labelNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((l: any) => (typeof l === "string" ? l : typeof l?.name === "string" ? l.name : ""))
    .filter(Boolean);
}

/**
 * `gh --json author` returns an OBJECT (recorded 2026-11-09 from qed:
 * {"id":"MDQ6VXNlcjY3NTEyODAx","is_bot":false,"login":"techafreshh","name":"Techa"}).
 * Normalize to the login, as labels are; strings pass for test fakes.
 * Anything without a login is undefined, and intake treats that as untrusted.
 */
export function authorLogin(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw || undefined;
  const login = (raw as any)?.login;
  return typeof login === "string" && login ? login : undefined;
}

// the token's account never changes inside one process; a failed lookup is
// not cached, so the next intake retries it
let viewerLoginCache: string | null = null;

export class Gh implements GhApi {
  constructor(public repo: string) {}

  issueList(state: "open" | "all", limit = 100): Promise<IssueLite[]> {
    return ghJson<(Omit<IssueLite, "labels" | "author"> & { labels: unknown; author?: unknown })[]>(this.repo, [
      "issue", "list", "--state", state, "--limit", String(limit),
      "--json", "number,title,body,labels,author,createdAt,state",
    ]).then((rs) => rs.map((r) => ({ ...r, labels: labelNames(r.labels), author: authorLogin(r.author) })));
  }

  /** The login of the account the factory's gh token belongs to — the author
   *  of every issue the slicer, discovery filing and regression pass open. */
  async viewerLogin(): Promise<string | null> {
    if (viewerLoginCache) return viewerLoginCache;
    const res = await sh(["gh", "api", "user", "--jq", ".login"], { timeoutMs: 30000 });
    const login = res.code === 0 ? res.stdout.trim() : "";
    if (login) viewerLoginCache = login;
    return login || null;
  }

  async issueView(n: number): Promise<IssueLite & { state: string }> {
    const r = await ghJson<Omit<IssueLite, "labels"> & { labels: unknown; state: string }>(this.repo, [
      "issue", "view", String(n), "--json", "number,title,body,labels,state",
    ]);
    return { ...r, labels: labelNames(r.labels) };
  }

  async issueComment(n: number, body: string): Promise<void> {
    await shOk(await sh(["gh", "issue", "comment", String(n), "--repo", this.repo, "--body", body]), "gh issue comment");
  }

  async issueComments(n: number): Promise<{ id: number; body: string; login: string }[]> {
    // --paginate: the evidence comment must be findable on a PR with more
    // comments than the API's default first page (PR #16 round 2)
    const res = await sh([
      "gh", "api", "--paginate", `repos/${this.repo}/issues/${n}/comments`,
      "--jq", "[.[] | {id: .id, body: .body, login: .user.login}]",
    ]);
    const out = shOk(res, "gh api issues comments").trim();
    if (!out) return [];
    try {
      // --paginate emits one JSON array per page — stitch them before parsing
      const pages = JSON.parse(`[${out.replace(/\]\s*\[/g, "],[")}]`).flat();
      return pages.filter((c: any) => typeof c.id === "number" && typeof c.body === "string" && typeof c.login === "string");
    } catch {
      return [];
    }
  }

  async issueCommentUpdate(commentId: number, body: string): Promise<void> {
    await shOk(
      await sh(["gh", "api", "-X", "PATCH", `repos/${this.repo}/issues/comments/${commentId}`, "-f", `body=${body}`]),
      "gh api patch comment"
    );
  }

  async issueClose(n: number): Promise<void> {
    await shOk(await sh(["gh", "issue", "close", String(n), "--repo", this.repo]), "gh issue close");
  }

  async issueCreate(title: string, body: string): Promise<number> {
    const res = await sh(["gh", "issue", "create", "--repo", this.repo, "--title", title, "--body", body]);
    const out = shOk(res, "gh issue create").trim();
    const m = out.match(/issues\/(\d+)/);
    if (!m) throw new Error(`could not parse issue number from: ${out.slice(0, 200)}`);
    return Number(m[1]);
  }

  /**
   * Label gate for parked issues. The factory's own label may not exist on a
   * fresh repo — create it and retry once before failing.
   */
  async issueAddLabels(n: number, labels: string[]): Promise<void> {
    if (labels.length === 0) return;
    const addArgs = () => [
      "gh", "issue", "edit", String(n), "--repo", this.repo,
      ...labels.flatMap((l) => ["--add-label", l]),
    ];
    if ((await sh(addArgs())).code === 0) return;
    for (const l of labels) {
      await shOk(
        await sh(["gh", "label", "create", l, "--repo", this.repo, "--force", "--color", "5319e5"]),
        "gh label create"
      );
    }
    shOk(await sh(addArgs()), "gh issue edit --add-label");
  }

  prListOpen(): Promise<PrLite[]> {
    return ghJson(this.repo, [
      "pr", "list", "--state", "open", "--limit", "100",
      "--json", "number,title,body,headRefName",
    ]);
  }

  prListMerged(limit = 50): Promise<PrLite[]> {
    return ghJson(this.repo, [
      "pr", "list", "--state", "merged", "--limit", String(limit),
      "--json", "number,title,body,headRefName",
    ]);
  }

  async prCreate(head: string, base: string, title: string, body: string): Promise<number> {
    // adopt an open PR for this branch instead of failing: a prior lap can
    // have opened it and then blocked/erroring — the reclaimed issue reuses it
    const open = await ghJson<any[]>(this.repo, [
      "pr", "list", "--state", "open", "--head", head, "--json", "number",
    ]);
    if (Array.isArray(open) && open.length > 0) return Number(open[0].number);
    const res = await sh([
      "gh", "pr", "create", "--repo", this.repo, "--head", head, "--base", base,
      "--title", title, "--body", body,
    ]);
    const out = shOk(res, "gh pr create").trim();
    const m = out.match(/pull\/(\d+)/);
    if (!m) throw new Error(`could not parse PR number from: ${out.slice(0, 200)}`);
    return Number(m[1]);
  }

  async prClose(n: number): Promise<void> {
    await shOk(await sh(["gh", "pr", "close", String(n), "--repo", this.repo]), "gh pr close");
  }

  async prChecks(n: number): Promise<CheckState[]> {
    const raw = await ghJson<any>(this.repo, [
      "pr", "view", String(n), "--json", "statusCheckRollup",
    ]);
    return checkStates(raw.statusCheckRollup);
  }

  /** cached after the first successful read; a failed read is not cached, so
   *  the CI gate's poll retries it instead of failing on one blip */
  private workflowCountCache: number | null = null;

  async workflowCount(): Promise<number> {
    if (this.workflowCountCache !== null) return this.workflowCountCache;
    const res = await sh(["gh", "api", `repos/${this.repo}/actions/workflows`]);
    let raw: unknown;
    try {
      raw = JSON.parse(shOk(res, "gh api actions/workflows"));
    } catch (e) {
      throw new Error(`could not parse workflow list: ${e instanceof Error ? e.message : String(e)}`);
    }
    const n = activeWorkflowCount(raw);
    this.workflowCountCache = n;
    return n;
  }

  /** The PR's head commit sha — the provenance anchor: what verify probed and
   *  what merge must still see (a moved head between the two is a refused merge). */
  async prHeadSha(n: number): Promise<string | null> {
    const raw = await ghJson<any>(this.repo, ["pr", "view", String(n), "--json", "headRefOid"]);
    return typeof raw?.headRefOid === "string" && raw.headRefOid ? raw.headRefOid : null;
  }

  async prMerge(n: number, method: "squash" | "merge" | "rebase", deleteBranch: boolean, matchHeadCommit?: string): Promise<void> {
    const args = ["gh", "pr", "merge", String(n), "--repo", this.repo, `--${method}`];
    if (deleteBranch) args.push("--delete-branch");
    // GitHub refuses the merge unless the head is still this sha — the
    // TOCTOU guard enforced server-side, atomically with the merge
    if (matchHeadCommit) args.push("--match-head-commit", matchHeadCommit);
    await shOk(await sh(args), "gh pr merge");
  }
}

export async function repoDefaultBranch(repo: string): Promise<string> {
  // `gh repo view` takes the repository positionally — it has no --repo flag.
  const res = await sh(["gh", "repo", "view", repo, "--json", "defaultBranchRef"]);
  const raw = JSON.parse(shOk(res, "gh repo view")) as any;
  const name = raw.defaultBranchRef?.name;
  if (!name) throw new Error(`could not read default branch of ${repo}`);
  return name;
}

/** Parse `gh repo view --json visibility` — the captured real shape (gh
 *  2.45.0) is {"visibility":"PUBLIC"}: the word, UPPERCASE, no isPrivate
 *  field. Parsers stay pure so the boundary rule can pin them to this
 *  capture. */
export function parseRepoVisibility(stdout: string): string | null {
  try {
    const raw = JSON.parse(stdout) as any;
    const v = raw?.visibility;
    return typeof v === "string" && v ? v.toUpperCase() : null;
  } catch {
    return null;
  }
}

/** PUBLIC | PRIVATE | INTERNAL, or null when the answer is unreadable (a
 *  rate limit, an expired token, a network blip). The security audit's
 *  publish gate treats null as DO NOT FILE — the gate exists to prevent a
 *  one-way disclosure, so the failure mode that publishes is the wrong
 *  default; the cost of failing closed is a missed filing that the next
 *  merge's scan retries (docs/acceptance.md). */
export async function repoVisibility(repo: string): Promise<string | null> {
  try {
    const res = await sh(["gh", "repo", "view", repo, "--json", "visibility"]);
    return parseRepoVisibility(shOk(res, "gh repo view"));
  } catch {
    return null;
  }
}

/**
 * CI gate: poll the PR's checks until every required check is present and
 * non-PENDING. Any required FAILURE fails fast. A required check that never
 * reports or never settles fails after the timeout — fail closed.
 *
 * `["*"]` is the autodetect form: everything the PR reports must pass. A repo
 * with no ACTIVE Actions workflows stays ungated; a repo with active workflows
 * is strict — if no check-run appears within `graceMs`
 * (`merge.ci_grace_seconds`, default 10 min), the lap fails instead of
 * merging. The grace is a reporting window, never a "no CI" conclusion for a
 * repo that has CI: a queued workflow run attaches no check-run until a job
 * starts, so an empty rollup is only trustworthy as "no CI" when the repo has
 * no active workflows at all.
 */
export const CI_AUTODETECT = "*";
/** how long a CI-configured repo gets to report its first check-run */
export const CI_GRACE_DEFAULT_MS = 600_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitChecks(
  gh: GhApi,
  pr: number,
  required: string[],
  timeoutMs: number,
  opts: { graceMs?: number; pollMs?: number } = {}
): Promise<{ pass: boolean; detail: string }> {
  if (required.length === 0) return { pass: true, detail: "no required checks configured" };
  const auto = required.includes(CI_AUTODETECT);
  const names = required.filter((r) => r !== CI_AUTODETECT);
  const deadline = Date.now() + timeoutMs;
  // the reporting window never outlives the overall check budget
  const graceMs = Math.min(opts.graceMs ?? CI_GRACE_DEFAULT_MS, timeoutMs);
  const pollMs = opts.pollMs ?? 15_000;
  const grace = Date.now() + graceMs;
  // fetched once per wait; a failed read is retried on the next poll
  let workflowCount: number | null = null;
  for (;;) {
    const checks = await gh.prChecks(pr);
    if (auto) {
      if (checks.length === 0) {
        if (workflowCount === null) {
          try {
            workflowCount = await gh.workflowCount();
          } catch {
            // an unreadable workflow list is not evidence of no CI; retry next poll
          }
        }
        // a repo with no workflows genuinely has no CI to gate on
        if (workflowCount === 0) return { pass: true, detail: "no CI workflows in the repo — nothing to gate on" };
        if (Date.now() < grace) {
          await sleep(pollMs);
          continue;
        }
        const minutes = Math.max(1, Math.round(graceMs / 60_000));
        if (workflowCount === null)
          return {
            pass: false,
            detail: `CI is configured but its workflows could not be read within ${minutes}m — refusing to merge without CI`,
          };
        return {
          pass: false,
          detail:
            `CI is configured (${workflowCount} active workflow${workflowCount === 1 ? "" : "s"}) but no checks were reported within ${minutes}m — ` +
            `refusing to merge without CI (make a workflow run on pull_request, or set merge.required_checks to [] to disable the CI gate)`,
        };
      }
      const failed = checks.filter((c) => CHECK_FAILED.test(c.state));
      if (failed.length > 0) {
        return { pass: false, detail: `CI checks failed: ${failed.map((c) => c.name).join(", ")}` };
      }
      const done = checks.filter((c) => !CHECK_PENDING.test(c.state));
      if (done.length === checks.length) return { pass: true, detail: "CI checks green" };
      if (Date.now() >= deadline) {
        return {
          pass: false,
          detail: `CI checks never settled within ${Math.round(timeoutMs / 60000)}m: ${checks.filter((c) => !done.includes(c)).map((c) => c.name).join(", ")}`,
        };
      }
      await sleep(pollMs);
      continue;
    }
    // one name can carry several runs (the rollup listed three "VS Code PR
    // Check" runs on one vscode PR): judge them all, like the ["*"] path does
    const runs = (r: string) => checks.filter((c) => c.name === r);
    const missing = names.filter((r) => runs(r).length === 0);
    const failed = names.filter((r) => runs(r).some((c) => CHECK_FAILED.test(c.state)));
    if (failed.length > 0) {
      return { pass: false, detail: `required checks failed: ${failed.join(", ")}` };
    }
    // present is not finished: a queued or running required check used to
    // pass here the moment it appeared (harmless only while the rollup
    // parse dropped every Actions check, so named checks never appeared)
    const pending = names.filter((r) => runs(r).some((c) => CHECK_PENDING.test(c.state)));
    if (missing.length === 0 && pending.length === 0) return { pass: true, detail: "required checks green" };
    if (Date.now() >= deadline) {
      const why = [
        missing.length ? `never reported: ${missing.join(", ")}` : "",
        pending.length ? `never settled: ${pending.join(", ")}` : "",
      ].filter(Boolean).join("; ");
      return {
        pass: false,
        detail: `required checks not green within ${Math.round(timeoutMs / 60000)}m — ${why}`,
      };
    }
    await sleep(pollMs);
  }
}
