import { sh } from "./sh";
import type { QualityConfig, RepoConfig } from "./types";

/**
 * The deterministic structure gate (docs/code-quality.md).
 *
 * Behavioral gates prove the product works; this one proves the change kept
 * the codebase navigable. It measures every changed CODE file against a line
 * budget with a ratchet:
 *
 *   - a new source file over the cap fails;
 *   - a file that crosses the cap in this diff fails;
 *   - a file already over the cap may shrink or stay flat, never grow.
 *
 * The ratchet is the whole point: a legacy god file must not freeze the repo
 * (a hard absolute cap would fail every lap that touches it), but every lap
 * that touches one must leave it no larger. The gate runs from git refs, so it
 * judges the pushed branch in every execution mode without trusting the agent
 * or reading the worktree. Findings go into the existing repair loop.
 */

export type ResolvedQuality = Required<Omit<QualityConfig, "exempt">> & { exempt: string[] };

/** Defaults are policy, not physics: 400 is the "start thinking about a seam"
 *  line, 800 the hard stop. A new file has no legacy, so it gets the same hard
 *  cap; tests are append-heavy and get 1,500. Generated/vendored/data files
 *  are exempt by path — the gate is about hand-written modules. */
export const DEFAULT_QUALITY: ResolvedQuality = {
  enabled: true,
  soft_file_lines: 400,
  max_file_lines: 800,
  max_new_file_lines: 800,
  max_test_lines: 1500,
  exempt: [
    "**/dist/**",
    "**/build/**",
    "**/out/**",
    "**/coverage/**",
    "**/node_modules/**",
    "**/vendor/**",
    "**/third_party/**",
    "**/third-party/**",
    "**/__generated__/**",
    "**/generated/**",
    "**/gen/**",
    "**/fixtures/**",
    "**/__fixtures__/**",
    "**/testdata/**",
    "**/migrations/**",
    "**/static/**",
    "**/*.min.*",
    "**/*.bundle.*",
    "**/*.generated.*",
    "**/*.d.ts",
    "**/*.lock",
    "**/package-lock.json",
    "**/bun.lock",
    "**/yarn.lock",
    "**/pnpm-lock.yaml",
    "**/poetry.lock",
    "**/Cargo.lock",
    "**/go.sum",
    "**/*.md",
    "**/*.mdx",
    "**/*.json",
    "**/*.yaml",
    "**/*.yml",
    "**/*.toml",
    "**/*.svg",
    "**/*.png",
    "**/*.jpg",
    "**/*.jpeg",
    "**/*.gif",
    "**/*.webp",
    "**/*.ico",
    "**/*.pdf",
    "**/*.zip",
    "**/*.woff",
    "**/*.woff2",
  ],
};

export function resolveQuality(cfg: Pick<RepoConfig, "quality">): ResolvedQuality {
  const q = cfg.quality ?? {};
  return {
    enabled: q.enabled ?? DEFAULT_QUALITY.enabled,
    soft_file_lines: q.soft_file_lines ?? DEFAULT_QUALITY.soft_file_lines,
    max_file_lines: q.max_file_lines ?? DEFAULT_QUALITY.max_file_lines,
    max_new_file_lines: q.max_new_file_lines ?? DEFAULT_QUALITY.max_new_file_lines,
    max_test_lines: q.max_test_lines ?? DEFAULT_QUALITY.max_test_lines,
    // an explicit [] is an opt-out, not "use defaults"
    exempt: [...(q.exempt ?? DEFAULT_QUALITY.exempt)],
  };
}

/** The extension set the gate calls code. An unknown extension is data or
 *  tooling output, not a module; skipping it keeps the gate language-agnostic
 *  without failing repos for a large CSV/fixture/asset. */
const CODE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".go", ".rs", ".java", ".kt", ".kts", ".rb", ".php", ".cs",
  ".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh",
  ".swift", ".scala", ".lua", ".gd", ".sh", ".bash", ".zsh", ".sql",
  ".vue", ".svelte", ".astro", ".dart",
  ".ex", ".exs", ".erl", ".hrl", ".fs", ".fsx", ".clj", ".cljs", ".cljc",
  ".elm", ".nim", ".zig", ".v", ".sv", ".vhd",
  ".html", ".htm", ".css", ".scss", ".less",
]);

const TEST_DIR_RE = /(^|\/)(__tests__|tests?|specs?)\//i;
const TEST_FILE_RE =
  /(\.(test|spec)\.[^/]+$)|(_test\.(go|py|rb|exs?|dart|cs|fs|clj|cljs))$|((^|\/)test_.*\.py$)|((Test|Tests|Spec)\.(java|kt|kts|cs|scala|php))$|(_spec\.rb$)/i;

const stripDot = (p: string) => p.replace(/^\.\//, "");

/** A tiny glob matcher for the exempt list: a double star spans directories,
 *  a double star followed by a slash also matches zero directories, and a
 *  single star stays inside one path segment. No dependency; the patterns
 *  live in one place and are tested directly. */
export function globMatch(path: string, glob: string): boolean {
  return globToRegExp(stripDot(glob)).test(stripDot(path));
}

function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

export type StructureKind = "source" | "test" | "exempt";

export interface PathClass {
  kind: StructureKind;
  reason?: string;
}

export function classifyPath(path: string, policy: ResolvedQuality): PathClass {
  const p = stripDot(path);
  for (const g of policy.exempt) {
    if (globMatch(p, g)) return { kind: "exempt", reason: `exempt glob ${g}` };
  }
  const dot = p.lastIndexOf(".");
  const ext = dot >= 0 ? p.slice(dot).toLowerCase() : "";
  if (!CODE_EXTENSIONS.has(ext)) return { kind: "exempt", reason: "not a code file" };
  if (TEST_DIR_RE.test(p) || TEST_FILE_RE.test(p)) return { kind: "test" };
  return { kind: "source" };
}

export type StructureAction = "created" | "modified" | "deleted" | "renamed" | "copied";

export interface StructureFileStat {
  path: string;
  old_path?: string;
  kind: StructureKind;
  action: StructureAction;
  /** line count on the base ref; 0 for a created/copied file */
  before: number | null;
  /** line count on the head ref; 0 for a deleted file, null for binary */
  after: number | null;
  delta: number | null;
  /** the cap that applied to this file (source or test) */
  cap: number;
  over: boolean;
  soft: boolean;
  exempt_reason?: string;
}

export interface StructureFailure {
  gate: "structure";
  detail: string;
  repair: string;
}

export interface StructureGateResult {
  pass: boolean;
  failures: StructureFailure[];
  stats: StructureFileStat[];
  summary: string;
}

interface DiffEntry {
  status: string;
  path: string;
  oldPath?: string;
}

/**
 * `git diff --name-status -M -z base...head`: every changed path with rename
 * detection. Three dots judge the branch as it would land on its merge base,
 * the same shape the changed gate uses. NUL separation keeps spaces and
 * non-ASCII paths intact.
 */
async function changedEntries(cwd: string, baseRef: string, headRef: string): Promise<DiffEntry[]> {
  const r = await sh(
    ["git", "-C", cwd, "diff", "--name-status", "-M", "-z", `${baseRef}...${headRef}`],
    { timeoutMs: 60_000 }
  );
  if (r.code !== 0) {
    throw new Error(`git diff ${baseRef}...${headRef} failed (exit ${r.code}): ${r.stderr.trim().slice(0, 300)}`);
  }
  const parts = r.stdout.split("\0").filter((p) => p.length > 0);
  const out: DiffEntry[] = [];
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++];
    if (/^[RC]\d*$/.test(status)) {
      const oldPath = parts[i++];
      const path = parts[i++];
      if (oldPath && path) out.push({ status, oldPath, path });
    } else {
      const path = parts[i++];
      if (path) out.push({ status, path });
    }
  }
  return out;
}

/**
 * A cheap binary check over the blob head. The old implementation skipped
 * binary files via a NUL byte in the buffered text; the streaming rewrite
 * must keep that exemption (docs/code-quality.md promises binary/absent
 * paths are skipped, never guessed).
 */
async function isBinaryAt(cwd: string, ref: string, path: string): Promise<boolean> {
  const r = await sh(
    ["bash", "-c", 'git -C "$1" show "$2" 2>/dev/null | head -c 65536 | od -An -tx1 -v | grep -q " 00"', "_", cwd, `${ref}:${path}`],
    { timeoutMs: 30_000 }
  );
  return r.code === 0;
}

/**
 * Line count at a git ref, or null when the path is absent/unreadable/binary.
 * The count happens INSIDE the pipe: `sh` caps stdout at 2 MB, so buffering a
 * multi-MB file here would silently truncate the count and fail open (a
 * 900-line / 2.7 MB file looked like 727 lines in review). `awk` streams the
 * blob and prints only the count; pipefail keeps an absent path/git error
 * distinguishable from an empty file.
 */
async function lineCountAt(cwd: string, ref: string, path: string): Promise<number | null> {
  if (await isBinaryAt(cwd, ref, path)) return null;
  const r = await sh(
    ["bash", "-c", 'set -o pipefail; git -C "$1" show "$2" 2>/dev/null | awk "END{print NR}"', "_", cwd, `${ref}:${path}`],
    { timeoutMs: 30_000 }
  );
  if (r.code !== 0) return null;
  const n = Number(r.stdout.trim());
  return Number.isFinite(n) ? n : null;
}

function softCap(kind: StructureKind, policy: ResolvedQuality): number {
  // tests are append-heavy; warning at 400 would train everyone to ignore the
  // receipt. Warn at two-thirds of the test cap instead.
  return kind === "test" ? Math.round(policy.max_test_lines * 0.67) : policy.soft_file_lines;
}

/**
 * Judge one file's before/after shape. Pure so every branch (new file,
 * crossing, over-cap growth, ratchet, rename, test cap) is unit-testable
 * without git or a filesystem.
 */
export function evaluateStructure(
  stat: StructureFileStat,
  policy: ResolvedQuality
): { failure?: StructureFailure; warning?: string } {
  if (stat.kind === "exempt" || stat.after === null) return {};
  const before = stat.before ?? 0;
  const after = stat.after;
  const cap = stat.cap;
  const isTest = stat.kind === "test";
  const noun = isTest ? "test file" : "source file";
  const capLabel = isTest ? `test cap ${cap}` : `cap ${cap}`;

  const failure = (detail: string, tail: string): StructureFailure => ({
    gate: "structure",
    detail,
    repair:
      `The structure gate rejected this change's SHAPE, not its behavior. ${detail} ` +
      `Move the behavior into the module that owns it and leave the entrypoint/composition file a caller. ` +
      `Split by responsibility, never by arbitrary line count; do not create a one-caller abstraction. ${tail} ` +
      `The next attempt must leave the gate green.`,
  });

  if (stat.action === "created" || stat.action === "copied" || before === 0) {
    const newCap = isTest ? cap : Math.min(policy.max_new_file_lines, cap);
    if (after > newCap) {
      return {
        failure: failure(
          `${stat.path} is a new ${noun} with ${after} lines (new-file cap ${newCap}).`,
          "A new file has no legacy excuse: split it before the first commit."
        ),
      };
    }
  } else if (before > cap) {
    if (after > before) {
      return {
        failure: failure(
          `${stat.path} is already ${before} lines (over the ${capLabel}) and this diff grows it to ${after} (+${after - before}).`,
          "A file over the cap may shrink or stay flat, never grow: extract the added behavior and leave the original at or below its previous size."
        ),
      };
    }
  } else if (after > cap) {
    return {
      failure: failure(
        `${stat.path} grew from ${before} to ${after} lines, crossing the ${capLabel}.`,
        `The file must stay at or below ${cap}: extract the new behavior before adding it.`
      ),
    };
  }

  if (after > cap) {
    return {
      warning: `${stat.path} is ${after} lines (over the ${capLabel}, but this diff shrank it from ${before}) — keep extracting.`,
    };
  }
  const soft = softCap(stat.kind, policy);
  if (after > soft) {
    return { warning: `${stat.path} is ${after} lines (soft budget ${soft}${isTest ? "/test" : ""}) — look for a seam.` };
  }
  return {};
}

export interface StructureGateOpts {
  /** host/compose: the issue worktree. machine modes: the source checkout. */
  cwd: string;
  /** e.g. origin/main */
  baseRef: string;
  /** host/compose: HEAD. machine modes: origin/factory/issue-<n>. */
  headRef: string;
  cfg: Pick<RepoConfig, "quality">;
}

/**
 * The gate itself: changed code files from git, judged against the policy.
 * Throws only when git cannot read the diff (the caller turns that into a
 * fail-closed finding); a binary/absent path is skipped, never guessed.
 */
export async function runStructureGate(opts: StructureGateOpts): Promise<StructureGateResult> {
  const policy = resolveQuality(opts.cfg);
  if (!policy.enabled) {
    return { pass: true, failures: [], stats: [], summary: "structure: gate disabled (quality.enabled=false)" };
  }
  const entries = await changedEntries(opts.cwd, opts.baseRef, opts.headRef);
  const stats: StructureFileStat[] = [];
  const failures: StructureFailure[] = [];
  const warnings: string[] = [];

  for (const e of entries) {
    const cls = classifyPath(e.path, policy);
    const isRename = e.status.startsWith("R");
    const isCopy = e.status.startsWith("C");
    const action: StructureAction = isRename
      ? "renamed"
      : isCopy
        ? "copied"
        : e.status === "A"
          ? "created"
          : e.status === "D"
            ? "deleted"
            : "modified";
    const cap = cls.kind === "test" ? policy.max_test_lines : policy.max_file_lines;

    let before: number | null = null;
    let after: number | null = null;
    if (cls.kind !== "exempt") {
      before =
        action === "created" || action === "copied"
          ? 0
          : ((await lineCountAt(opts.cwd, opts.baseRef, isRename ? e.oldPath! : e.path)) ?? 0);
      after = action === "deleted" ? 0 : await lineCountAt(opts.cwd, opts.headRef, e.path);
    }

    const stat: StructureFileStat = {
      path: e.path,
      ...(e.oldPath ? { old_path: e.oldPath } : {}),
      kind: cls.kind,
      action,
      before,
      after,
      delta: before !== null && after !== null ? after - before : null,
      cap,
      over: after !== null && cls.kind !== "exempt" && after > cap,
      soft: after !== null && cls.kind !== "exempt" && after > softCap(cls.kind, policy),
      ...(cls.reason ? { exempt_reason: cls.reason } : {}),
    };
    stats.push(stat);
    if (cls.kind === "exempt" || after === null) continue;
    const verdict = evaluateStructure(stat, policy);
    if (verdict.failure) failures.push(verdict.failure);
    if (verdict.warning) warnings.push(verdict.warning);
  }

  failures.sort((a, b) => a.detail.localeCompare(b.detail));
  const checked = stats.filter((s) => s.kind !== "exempt" && s.after !== null && s.action !== "deleted");
  const largest = checked.slice().sort((a, b) => (b.after ?? 0) - (a.after ?? 0))[0];
  const summary = [
    `structure: ${checked.length} changed code file(s) checked, ${failures.length} over budget, ${warnings.length} warning(s)`,
    largest ? `largest ${largest.path} ${largest.after} lines` : "",
  ]
    .filter(Boolean)
    .join("; ");
  return {
    pass: failures.length === 0,
    failures,
    stats,
    summary:
      summary +
      (warnings.length > 0 ? ` — ${warnings.slice(0, 3).join("; ")}${warnings.length > 3 ? " …" : ""}` : ""),
  };
}

/** The numeric policy as prompt lines. Shared by plan, implement, review and
 *  the runtime context so every stage sees the same budgets the gate uses. */
export function structureBudgetText(policy: ResolvedQuality): string[] {
  return [
    `- Structure budget (the verify gate enforces it): source files warn at ${policy.soft_file_lines} lines and fail over ${policy.max_file_lines}; a new source file may not exceed ${policy.max_new_file_lines}; test files may not exceed ${policy.max_test_lines}. Generated, vendored, minified, lock and data files are exempt.`,
    "- A file is a module boundary, not a bucket: entrypoints compose, domain modules own behavior, dependencies point inward. Split by responsibility, never by arbitrary line count; do not create a one-caller abstraction.",
    "- A file already over the hard cap may shrink or stay flat but must not grow. Extract the seam into a module first, then add. When a plan would grow an over-cap file, the split is part of the plan, not a follow-up.",
  ];
}

export function structureBudgetLines(cfg: Pick<RepoConfig, "quality">): string[] {
  return structureBudgetText(resolveQuality(cfg));
}

/** Prompt contract for the structure gate: the budgets when enabled, an
 *  explicit disabled note when the repo opted out. Never announce a gate the
 *  config turned off. */
export function structureContractLines(cfg: Pick<RepoConfig, "quality">): string[] {
  const policy = resolveQuality(cfg);
  return policy.enabled
    ? structureBudgetText(policy)
    : ["- Structure gate is DISABLED for this repo (quality.enabled=false): no line budgets are enforced; do not sacrifice clarity to hit one."];
}
