import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { sh, shOk } from "./sh";
import type { RepoConfig } from "./types";

export const repoDir = (stateDir: string, slug: string) => join(stateDir, "repos", slug);
export const sourceDir = (stateDir: string, slug: string) => join(repoDir(stateDir, slug), "source");
export const issueDir = (stateDir: string, slug: string, n: number) =>
  join(repoDir(stateDir, slug), "issues", String(n));

/**
 * Retire saved lap memory (plan.md, findings.md) so the next lap starts that
 * part over. Files are renamed to <name>.superseded-<time>.md, never deleted:
 * forensics keep every plan an issue ever had. Returns the names it moved.
 */
export function supersedeIssueFiles(stateDir: string, slug: string, n: number, names: string[]): string[] {
  const dir = issueDir(stateDir, slug, n);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const moved: string[] = [];
  for (const name of names) {
    const p = join(dir, name);
    if (!existsSync(p)) continue;
    try {
      renameSync(p, join(dir, `${name.replace(/\.md$/, "")}.superseded-${stamp}.md`));
      moved.push(name);
    } catch {}
  }
  return moved;
}
export const sessionDir = (stateDir: string, slug: string, n: number) =>
  join(issueDir(stateDir, slug, n), "sessions");
export const worktreeDir = (stateDir: string, slug: string, n: number) =>
  join(stateDir, "worktrees", slug, `issue-${n}`);
export const branchName = (n: number) => `factory/issue-${n}`;

export async function gitIn(dir: string, args: string[]): Promise<string> {
  return shOk(await sh(["git", "-C", dir, ...args], { timeoutMs: 120000 }), `git ${args.join(" ")}`);
}

const LOCKFILE_RE =
  /(^|\/)(package-lock\.json|bun\.lockb|bun\.lock|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Cargo\.lock|go\.sum)$/;

/** Only lockfiles changed → the implementer shipped nothing of substance. */
export function lockfileOnly(paths: string[]): boolean {
  return paths.length > 0 && paths.every((p) => LOCKFILE_RE.test(p));
}

/**
 * The main checkout: cloned once, fetched + hard-reset every lap so the
 * planner always sees true main. Agent work never happens here (it happens
 * in per-issue worktrees), so the hard reset is safe.
 */
export async function ensureSource(stateDir: string, cfg: RepoConfig): Promise<string> {
  const src = sourceDir(stateDir, cfg.slug);
  const origin = cfg.origin_url ?? `https://github.com/${cfg.repo}.git`;
  if (!existsSync(src)) {
    mkdirSync(repoDir(stateDir, cfg.slug), { recursive: true });
    await shOk(await sh(["git", "clone", origin, "source"], { cwd: repoDir(stateDir, cfg.slug), timeoutMs: 600000 }), "git clone");
  } else {
    await shOk(await sh(["git", "fetch", "origin", "--prune"], { cwd: src, timeoutMs: 300000 }), "git fetch");
    await shOk(
      await sh(["git", "reset", "--hard", `origin/${cfg.default_branch}`], { cwd: src }),
      "git reset"
    );
    await shOk(await sh(["git", "clean", "-fdq"], { cwd: src, timeoutMs: 120000 }), "git clean");
  }
  return src;
}

/**
 * Fresh-or-reused worktree for an issue: created on first implement attempt,
 * reused across the repair loop of the SAME issue (the agent iterates on
 * its own branch), never shared across issues.
 */
export async function addWorktree(stateDir: string, cfg: RepoConfig, n: number): Promise<string> {
  const wt = worktreeDir(stateDir, cfg.slug, n);
  if (existsSync(wt)) return wt;
  const src = sourceDir(stateDir, cfg.slug);
  mkdirSync(join(stateDir, "worktrees", cfg.slug), { recursive: true });
  const branch = branchName(n);
  const branchExists = await sh(["git", "show-ref", "--verify", `refs/heads/${branch}`], { cwd: src });
  if (branchExists.code === 0) {
    await shOk(await sh(["git", "worktree", "add", wt, branch], { cwd: src }), "git worktree add");
  } else {
    await shOk(
      await sh(["git", "worktree", "add", "-b", branch, wt, `origin/${cfg.default_branch}`], { cwd: src }),
      "git worktree add"
    );
  }
  return wt;
}

export async function removeWorktree(
  stateDir: string,
  cfg: RepoConfig,
  n: number,
  opts: { deleteBranch?: boolean } = {}
): Promise<void> {
  const wt = worktreeDir(stateDir, cfg.slug, n);
  const src = sourceDir(stateDir, cfg.slug);
  if (existsSync(wt)) {
    const res = await sh(["git", "worktree", "remove", "--force", wt], { cwd: src, timeoutMs: 120000 });
    if (res.code !== 0) rmSync(wt, { recursive: true, force: true }); // last resort; branch + PR survive for forensics
  }
  if (opts.deleteBranch) {
    await sh(["git", "branch", "-D", branchName(n)], { cwd: src }); // best-effort
  }
}

/** Best-effort remote branch cleanup. `unblock --prune` used to leave
 * refs/heads/factory/issue-N on GitHub, so the reclaimed issue's next push
 * bounced non-fast-forward. */
export async function deleteRemoteBranch(
  stateDir: string,
  cfg: RepoConfig,
  n: number
): Promise<void> {
  await sh(["git", "push", "origin", "--delete", branchName(n)], {
    cwd: sourceDir(stateDir, cfg.slug),
    timeoutMs: 120000,
  });
}

export async function uncommitted(worktree: string): Promise<string[]> {
  const out = await gitIn(worktree, ["status", "--porcelain"]);
  return out.split("\n").map((l) => l.trim()).filter(Boolean);
}

export async function commitsAhead(worktree: string, baseBranch: string): Promise<number> {
  const out = await gitIn(worktree, ["rev-list", "--count", `origin/${baseBranch}..HEAD`]);
  return Number(out.trim());
}

export async function changedPaths(worktree: string, baseBranch: string): Promise<string[]> {
  const out = await gitIn(worktree, ["diff", "--name-only", `origin/${baseBranch}...HEAD`]);
  return out.split("\n").map((l) => l.trim()).filter(Boolean);
}

export async function pushBranch(worktree: string, n: number): Promise<void> {
  await shOk(
    await sh(["git", "push", "-u", "origin", branchName(n)], { cwd: worktree, timeoutMs: 300000 }),
    "git push"
  );
}

// ── ref-based gates (instabox machine mode: the branch is pushed by the
// machine, the host only fetches and judges it) ──────────────────────────────

/** Bring the machine-pushed branch into the source checkout for host-side gates. */
export async function fetchBranch(stateDir: string, cfg: RepoConfig, n: number): Promise<void> {
  await shOk(
    await sh(["git", "fetch", "origin", branchName(n)], { cwd: sourceDir(stateDir, cfg.slug), timeoutMs: 300000 }),
    "git fetch origin " + branchName(n)
  );
}

export async function commitsAheadRef(dir: string, baseBranch: string, ref: string): Promise<number> {
  const out = await gitIn(dir, ["rev-list", "--count", `origin/${baseBranch}..origin/${ref}`]);
  return Number(out.trim());
}

export async function changedPathsFromRef(dir: string, baseBranch: string, ref: string): Promise<string[]> {
  const out = await gitIn(dir, ["diff", "--name-only", `origin/${baseBranch}...origin/${ref}`]);
  return out.split("\n").map((l) => l.trim()).filter(Boolean);
}

/** The patch text of the branch — the secret-leak gate scans exactly what
 *  the PR would add/remove (zero context keeps it to changed lines). */
export async function changedText(worktree: string, baseBranch: string): Promise<string> {
  return gitIn(worktree, ["diff", "--unified=0", `origin/${baseBranch}...HEAD`]);
}

export async function changedTextFromRef(dir: string, baseBranch: string, ref: string): Promise<string> {
  return gitIn(dir, ["diff", "--unified=0", `origin/${baseBranch}...origin/${ref}`]);
}

/**
 * Per-repo git mutex (in-process): parallel lanes share one source checkout,
 * and git is not fond of concurrent `worktree add` / `fetch && reset` / ref
 * reads on the same .git. Lives here so verify's ref gates take it too.
 */
const sourceLocks = new Map<string, Promise<unknown>>();
export async function withSourceLock<T>(slug: string, fn: () => Promise<T>): Promise<T> {
  const prev = sourceLocks.get(slug) ?? Promise.resolve();
  const task = prev.then(fn, fn);
  sourceLocks.set(slug, task.catch(() => {}));
  return task;
}
