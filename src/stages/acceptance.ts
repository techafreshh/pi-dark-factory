import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ShRes } from "../sh";
import type { Ledger } from "../ledger";
import {
  acceptanceRunningPath,
  acceptanceRunsToday,
  withAcceptanceMarker,
  e2eSuiteDir,
  e2eSuiteExists,
  prdPath,
  readAcceptanceState,
  recordAcceptanceRun,
  writeAcceptanceState,
  type AcceptanceLast,
} from "../acceptance-state";
import {
  collectArtifacts,
  evidenceDir,
  finalizeEvidence,
  imageTypeOf,
  MAX_BOX_IMAGE_BYTES,
  newEvidenceRun,
  pruneEvidence,
  readRegularFile,
  safeRelPath,
  type EvidenceArtifact,
  type EvidenceBundle,
  type EvidenceManifest,
  type EvidenceShot,
  type EvidenceSuite,
  type EvidenceTest,
} from "../evidence";
import { resolveScenarioPort, runScenario, runScenarioInMachine, loadScenario, type ScenarioSpec } from "../scenario";
import { agentEnv } from "../agentenv";
import { fileFactoryIssues, WONTFIX_LABEL } from "../fileissues";
import { ensureSource, sourceDir } from "../gitws";
import { formatAgentsDocForPrompt, readAgentsDocFrom } from "../agents-doc";
import type { GhApi } from "../gh";
import { buildMachineEnvFile, bootstrapScriptFor, escapeSh, repoDirFor, type LapMachineLike, type MachineStageResult } from "../machine";
import { readDeclaredRepoSecrets, renderSecretExports } from "../secrets";
import { resolveModels } from "../config";
import { PRD_GAP_LABEL } from "../security";
import { buildStageCmd } from "../env";
import { receipt } from "../receipts";
import { sh } from "../sh";
import type { CallStageFn } from "../tick";
import { isMachineMode, type ModelSpec, type RepoConfig, type StageModels } from "../types";
import { renderRequiredSkills } from "../skill-policy";
import { mcpPromptNote, mcpStageToolEntries } from "../mcp";

/**
 * PRD-delivery acceptance (docs/acceptance.md) — the loops that check
 * whether the built product delivered the PRD, and turn every gap into an
 * issue the normal lap loop then fixes:
 *
 *  1. runE2eSuite — the authored browser suite (state/repos/<slug>/e2e/ +
 *     the `e2e` framework toolchain) run deterministically against a served
 *     product. The per-merge regression hook calls this on merged main.
 *  2. runPrdAcceptance — the drain-time pass: serve the product the way
 *     verify does (the scenario runners' deterministic setup → start →
 *     readiness), run the suite, then run the acceptance agent stage over
 *     the whole PRD with agent-browser while the product stays up. Gaps
 *     file as [prd-gap] issues; a walk that verifies everything records a
 *     PASS bound to (backlog generation, main HEAD).
 *
 * The acceptance never trusts an agent to start the product it is judged
 * on, and the PRD text lives in factory state, outside the repo — the same
 * "acceptance lives outside the repo" rule as runtime.json/holdout.json.
 */

export const ACCEPTANCE_SYSTEM = `You are the acceptance agent of an unattended software factory. The factory built this product from a PRD, issue by issue; your job is to judge whether the RUNNING PRODUCT delivers the PRD — not whether the code looks right.

Rules:
- Verify against the live app with a real browser: use the agent-browser CLI (the agent-browser skill documents every command) or plain curl for API-only claims. Never judge from source code alone.
- The product URL is given in your prompt. It is already running; do not start, stop or reconfigure it.
- Walk EVERY deliverable the PRD states. For each one, attempt it in the browser the way a user would, and record delivered or missing.
- If stored e2e suite results are given, weigh them but judge the PRD yourself: a green suite does not make a missing feature delivered, and a failing suite does not make a working feature missing.
- You may author or extend e2e tests (the \`e2e\` framework: files ending .e2e.ts plus an e2e.config.ts) into the output directory named in your prompt. Only encode behavior you actually SAW work or fail; prefer deterministic Playwright-style assertions, and use agent steps only where a flow truly needs judgment.
- Judge visible UI quality against the PRD's design direction and the repo's DESIGN.md (when present), not just API behavior: broken layout, misaligned/unpadded pages, missing navigation/information architecture, drift from DESIGN.md tokens/typography/layout/Do-Don't, raw unstyled controls where the stack has a UI library, unreadable typography, missing loading/empty/error/disabled states, or horizontal scroll at 360px are gaps. Capture/screenshot desktop and mobile views while walking and include concrete observations.
- Change nothing in the repo clone, and never fix code. You are a judge and a test author, not a builder.`;

export const ACCEPTANCE_DAILY_CAP = 2;

/** The one e2e.config.ts shape the installed e2e (0.23.x) accepts. The old
 *  `defineConfig` helper was removed in e2e 0.5: importing it makes the config
 *  fail to load (CONFIG_LOAD_FAILED) and the run writes no report, which
 *  silently disabled the e2e gate on every later lap. */
export const E2E_CONFIG_SHAPE = [
  'import type { E2EConfig } from "e2e";',
  'import { web } from "@e2e-dev/web";',
  "",
  "export default {",
  "  targets: [",
  "    {",
  "      engine: web(),",
  '      app: { url: process.env.APP_URL ?? "http://127.0.0.1:3000" },',
  "    },",
  "  ],",
  "} satisfies E2EConfig;",
].join("\n");

/** Lenient verdict parser — the review verdict's discipline: structure is
 *  parsed from the model's final text, and when neither a VERDICT line nor
 *  a GAPS section exists the walk fails closed (records a failed run, files
 *  nothing) instead of guessing. */
export interface AcceptanceGap {
  requirement: string;
  gap: string;
  severity: "major" | "minor";
  repro?: string;
}

export function parseAcceptanceVerdict(text: string): { delivered: boolean | null; gaps: AcceptanceGap[] } {
  const gaps: AcceptanceGap[] = [];
  let inGaps = false;
  let sawDelivered = false;
  let sawGapsVerdict = false;
  // the WHOLE text is scanned: a verdict line placed first must not hide
  // GAPS bullets that follow it (the verdict only wins when no gaps parsed)
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (/^VERDICT\s*:\s*DELIVERED/i.test(line)) sawDelivered = true;
    if (/^VERDICT\s*:\s*GAPS/i.test(line)) sawGapsVerdict = true;
    if (/^#{1,4}\s*GAPS?/i.test(line) || /^GAPS?\s*:?\s*$/i.test(line)) inGaps = true;
    // a new markdown heading (other than GAPS) ends the section
    else if (/^#{1,4}\s/.test(line)) inGaps = false;
    if (!inGaps) continue;
    // "- requirement :: gap :: major|minor :: repro" — a missing severity
    // defaults to major (fail-safe: majors are worked first; a mislabeled
    // minor would silently defer)
    if (!/^[-*]\s/.test(line)) continue;
    const parts = line.replace(/^[-*]\s*/, "").split("::").map((s) => s.trim());
    if (parts.length < 2 || !parts[0]) continue;
    gaps.push({
      requirement: parts[0],
      gap: parts[1],
      severity: /minor/i.test(parts[2] ?? "") ? "minor" : "major",
      repro: parts[3] || undefined,
    });
  }
  if (gaps.length > 0) return { delivered: false, gaps };
  if (sawDelivered) return { delivered: true, gaps: [] };
  if (sawGapsVerdict) return { delivered: false, gaps: [] }; // "gaps" claimed but none parsable — fail, file nothing
  return { delivered: null, gaps: [] };
}

/** The e2e run's machine-readable contract, typed from the captured fixture
 *  (test/fixtures/e2e-report-pass.json — e2e 0.23.1). Defensive: fields may
 *  be absent on odd exits; everything read is optional. `tests`/`artifacts`
 *  are the evidence layer: per-test statuses and the screenshots the runner
 *  already attaches to failed attempts. */
export interface E2eSummary extends EvidenceSuite {}

function attemptError(attempt: any): string | undefined {
  if (attempt?.error?.message) return String(attempt.error.message).slice(0, 400);
  if (attempt?.failure) return String(JSON.stringify(attempt.failure)).slice(0, 400);
  return undefined;
}

export function parseE2eReport(text: string): E2eSummary | null {
  try {
    const j = JSON.parse(text);
    const run = j?.run;
    if (!run || typeof run !== "object" || typeof run.status !== "string") return null;
    const s = run.summary ?? {};
    const results: any[] = Array.isArray(run.results) ? run.results : [];
    const testIdOf = (r: any) => String(r.testId ?? r.titlePath?.join(" > ") ?? "?");
    const tests: EvidenceTest[] = results.map((r: any) => {
      const attempts = Array.isArray(r.attempts) ? r.attempts : [];
      const last = attempts[attempts.length - 1];
      return {
        file: String(r.file ?? "?"),
        testId: testIdOf(r),
        status: String(r.status ?? "?"),
        durationMs: typeof last?.durationMs === "number" ? last.durationMs : undefined,
        attempts: attempts.length || undefined,
        error: attemptError(last),
      };
    });
    // the runner records artifacts per attempt (and occasionally per step);
    // their `path` is relative to the run's `.e2e` directory
    const artifacts: EvidenceArtifact[] = [];
    for (const r of results) {
      const attempts = Array.isArray(r.attempts) ? r.attempts : [];
      for (const att of attempts) {
        const steps = Array.isArray(att?.steps) ? att.steps : [];
        const found = [...(Array.isArray(att?.artifacts) ? att.artifacts : []), ...steps.flatMap((st: any) => st?.artifacts ?? [])];
        for (const a of found) {
          if (!a?.path || !a?.kind) continue;
          artifacts.push({
            kind: String(a.kind),
            path: String(a.path),
            size: typeof a.size === "number" ? a.size : undefined,
            sha256: a.sha256 ? String(a.sha256) : undefined,
            testId: testIdOf(r),
            status: String(att?.status ?? r.status ?? "?"),
          });
        }
      }
    }
    const failures = results
      .filter((r: any) => r?.status && r.status !== "passed")
      .map((r: any) => {
        const att = Array.isArray(r.attempts) ? r.attempts[r.attempts.length - 1] : undefined;
        return {
          file: String(r.file ?? "?"),
          testId: testIdOf(r),
          status: String(r.status),
          error: attemptError(att),
        };
      });
    return {
      status: String(run.status ?? "unknown"),
      passed: Number(s.passed) || 0,
      failed: Number(s.failed) || 0,
      flaky: Number(s.flaky) || 0,
      skipped: Number(s.skipped) || 0,
      failures,
      tests,
      artifacts,
    };
  } catch {
    return null;
  }
}

/** One shared toolchain per lane: host-side the host-tools verb installs it
 *  under ~/.pdf/e2e-toolchain; in-box the bake script puts it at /opt/pdf-e2e
 *  (browsers beside it, at <toolchain>-browsers). Overridable without a deploy. */
/** where the suite lives inside a box (the walk ships it there; the verify
 *  gate's machine lane ships to the same path) */
export const BOX_SUITE_DIR = "/tmp/pdf-e2e-suite";

export const hostToolchainDir = () => process.env.PDF_E2E_TOOLCHAIN_DIR ?? join(process.env.HOME ?? "", ".pdf", "e2e-toolchain");
export const boxToolchainDir = () => process.env.PDF_E2E_BOX_TOOLCHAIN_DIR ?? "/opt/pdf-e2e";

/** The command that runs the suite against the product the scenario runner
 *  already started ($PORT is exported by both lanes). The suite resolves the
 *  toolchain through a symlinked node_modules — ESM import specifiers ignore
 *  NODE_PATH, a symlink walks the real tree — and browsers come from the
 *  toolchain-browsers dir beside it in BOTH lanes (the host-tools install and
 *  the Docker bake put them there; the default ~/.cache path is never
 *  relied on). Prints "PDFE2ERC=<n>" then the report.json base64 (or
 *  PDFE2ENOREPORT), and EXITS with the suite's rc. */
export function e2eRunCommand(opts: { suiteDir: string; toolchainDir: string; inBox: boolean }): string {
  return [
    `cd ${opts.suiteDir}`,
    // ALWAYS relink: an existing symlink could point at a previous
    // toolchain (a changed override, a stale dir) and silently run the
    // wrong runner — ln -sfn is idempotent and costs nothing
    `ln -sfn ${opts.toolchainDir}/node_modules node_modules`,
    `export APP_URL="http://127.0.0.1:$PORT"`,
    `export CI=1`,
    `export PLAYWRIGHT_BROWSERS_PATH=${opts.toolchainDir}-browsers`,
    // a stale report.json (the host suite dir persists across laps, the box
    // copy across repair attempts) must never fake a green gate or blame the
    // agent for old failures — the run starts from nothing
    `rm -rf .e2e`,
    `npx --no-install e2e run > run.log 2>&1`,
    `RC=$?`,
    `echo "PDFE2ERC=$RC"`,
    `if [ -f .e2e/report.json ]; then base64 -w0 .e2e/report.json; else echo PDFE2ENOREPORT; fi`,
    // collection errors (NO_TESTS, bad config) write NO report and rc != 0 —
    // without the run log the receipt can only say "unparsable", which sent
    // the 2026-11-15 rollout to a full debug box to learn the test glob was
    // wrong. Frame the tail so every failure names its cause.
    `echo "PDFE2ELOGBEGIN"`,
    `tail -c 1500 run.log 2>/dev/null`,
    `echo "PDFE2ELOGEND"`,
    `exit $RC`,
  ].join("\n");
}

/** Parse the framed output of e2eRunCommand (rc line + report b64 + log tail). */
export function parseE2eRunOutput(stdout: string): { rc: number | null; report: E2eSummary | null; logTail: string } {
  const logIdx = stdout.indexOf("PDFE2ELOGBEGIN");
  const head = logIdx === -1 ? stdout : stdout.slice(0, logIdx);
  const lines = head.split("\n");
  const rcLine = lines.find((l) => l.startsWith("PDFE2ERC="));
  const rc = rcLine ? Number(rcLine.slice("PDFE2ERC=".length)) : null;
  const b64 = lines.filter((l) => /^[A-Za-z0-9+/=]{100,}$/.test(l.trim())).pop()?.trim();
  const report = b64 && b64 !== "PDFE2ENOREPORT" ? parseE2eReport(Buffer.from(b64, "base64").toString("utf8")) : null;
  const logTail =
    logIdx === -1
      ? ""
      : stdout
          .slice(logIdx + "PDFE2ELOGBEGIN".length)
          .replace(/PDFE2ELOGEND[\s\S]*$/, "")
          // strip ANSI, squash whitespace: the log rides receipts
          .replace(/\x1b\[[0-9;]*m/g, "")
          .replace(/\s+/g, " ")
          .trim();
  return { rc, report, logTail };
}

export function summarizeE2e(report: E2eSummary | null, rc: number | null, logTail = ""): string {
  if (report) return `suite ${report.status}: ${report.passed} passed, ${report.failed} failed${report.flaky ? `, ${report.flaky} flaky` : ""}`;
  const cause = logTail ? ` — runner log: ${logTail.slice(0, 220)}` : "";
  return `no parsable e2e report (rc ${rc ?? "?"})${cause}`;
}

const b64TarOf = async (dir: string, timeoutMs = 60_000): Promise<string> => {
  const res = await sh(["bash", "-c", `tar czf - -C ${dir} --exclude=node_modules --exclude=.e2e --exclude=run.log . | base64 -w0`], { timeoutMs });
  return res.stdout.trim();
};

/** The machine seam the suite needs — a LapMachineLike satisfies it
 *  structurally, and so does runVerify's narrow machine shape, so the SAME
 *  runner serves the verify gate (the lap's box) and the drain walk. */
export type SuiteMachine = {
  bash(script: string, opts?: { timeoutMs?: number }): Promise<ShRes>;
};

/** Ship the suite files into the box (b64 tar over the exec channel — the
 *  same channel skills ride). */
export async function shipSuiteInBox(machine: SuiteMachine, suiteDir: string, boxDir: string): Promise<void> {
  const b64 = await b64TarOf(suiteDir);
  if (!b64) throw new Error(`could not tar the e2e suite at ${suiteDir}`);
  const res = await machine.bash(
    `rm -rf ${boxDir} && mkdir -p ${boxDir} && printf %s ${b64} | base64 -d | tar xzf - -C ${boxDir} && echo SHIPPED`,
    { timeoutMs: 120_000 }
  );
  if (!res.stdout.includes("SHIPPED")) {
    throw new Error(`could not ship the e2e suite into the box: ${(res.stderr.trim() || res.stdout.trim()).slice(0, 200)}`);
  }
}

/** Where the walk agent may have written the authored suite. The prompt
 *  names /tmp/pdf-e2e-out; `e2e-out` catches an agent that wrote relative to
 *  its cwd. The repo dir itself is deliberately NOT a root — a product with
 *  its own *.e2e.ts files would have them swept into the factory's gate
 *  (PR #16 review, M4). */
export const BOX_AUTHORING_ROOTS = ["/tmp/pdf-e2e-out", "e2e-out"];

/** Path of a collected file INSIDE the suite dir, relative — the framework's
 *  default test glob only matches files under the `tests/` subdirectory, so
 *  `tests/` must survive the trip (flattening it re-creates the NO_TESTS
 *  failure the layout fix removed, PR #16 H1). */
function suiteRelPath(p: string): string {
  let r = p.replace(/^\.\//, "");
  for (const pre of ["tmp/pdf-e2e-out/", "e2e-out/"]) {
    if (r.startsWith(pre)) {
      r = r.slice(pre.length);
      break;
    }
  }
  return r;
}

/** Copy every suite-shaped file under `dir` into the factory suite,
 *  preserving its path relative to `dir`. Skips node_modules/.e2e — an
 *  agent that installed inside outDir would otherwise have its whole
 *  dependency tree walked (PR #16 round 2, suggestion 4). */
function collectWalk(dir: string, dest: string, rel = ""): boolean {
  let copied = false;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory() && (e.name === "node_modules" || e.name === ".e2e")) continue;
    const from = join(dir, e.name);
    const relTo = rel ? join(rel, e.name) : e.name;
    if (e.isDirectory()) {
      if (collectWalk(from, dest, relTo)) copied = true;
      continue;
    }
    if (e.name.endsWith(".e2e.ts") || e.name.endsWith(".e2e.js") || e.name === "e2e.config.ts") {
      const to = join(dest, suiteRelPath(relTo));
      mkdirSync(dirname(to), { recursive: true });
      cpSync(from, to);
      copied = true;
    }
  }
  return copied;
}

/** A walk-authored screens.json is only installed after the caller approves it
 *  (the acceptance walk exercises a `setup` script against the live product
 *  first). A rejected or malformed file never breaks collection. */
export type ScreensApprove = (raw: unknown) => boolean | Promise<boolean>;

function screensSetupOf(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const setupRaw = (raw as { setup?: unknown }).setup;
  const setup = (
    Array.isArray(setupRaw)
      ? setupRaw.filter((s): s is string => typeof s === "string").join("\n")
      : typeof setupRaw === "string"
        ? setupRaw
        : ""
  ).trim();
  return setup || undefined;
}

async function installScreens(from: string, stateDir: string, slug: string, approve?: ScreensApprove): Promise<boolean> {
  try {
    const raw = JSON.parse(readFileSync(from, "utf8"));
    const valid =
      Array.isArray(raw) ||
      (!!raw && typeof raw === "object" && !Array.isArray(raw) && Array.isArray((raw as { routes?: unknown }).routes));
    if (!valid) return false;
    if (approve && !(await approve(raw))) return false;
    writeFileSync(screensPath(stateDir, slug), JSON.stringify(raw, null, 2) + "\n");
    return true;
  } catch {
    return false;
  }
}

/** Host-lane collection: the walk agent writes into `outDir` on the VPS. */
export async function collectFromHostDir(
  outDir: string,
  stateDir: string,
  slug: string,
  approve?: ScreensApprove,
  opts: { skipSuite?: boolean } = {}
): Promise<boolean> {
  try {
    const screens = await installScreens(join(outDir, "screens.json"), stateDir, slug, approve);
    const suite = opts.skipSuite ? false : collectWalk(outDir, e2eSuiteDir(stateDir, slug));
    return suite || screens;
  } catch {
    return false;
  }
}

/** Collect the suite files the walk agent authored in the box back into
 *  factory state (discoveries-<attempt>.json rides back the same way):
 *  find the suite-shaped files across every candidate root, tar exactly
 *  those, copy them path-preserved into factory state. */
export async function collectSuiteFromBox(
  machine: LapMachineLike,
  stateDir: string,
  slug: string,
  approve?: ScreensApprove,
  opts: { skipSuite?: boolean } = {}
): Promise<{ got: boolean; where: string }> {
  const roots = BOX_AUTHORING_ROOTS.join(" ");
  const res = await machine.bash(
    [
      `FILES=$(find ${roots} -maxdepth 2 \\( -name '*.e2e.ts' -o -name '*.e2e.js' -o -name 'e2e.config.ts' -o -name 'screens.json' \\) -not -path '*/node_modules/*' 2>/dev/null | sort -u)`,
      `[ -n "$FILES" ] && tar czf - $FILES 2>/dev/null | base64 -w0`,
    ].join("\n"),
    { timeoutMs: 60_000 }
  );
  const out = res.stdout.trim().split("\n").filter((l) => /^[A-Za-z0-9+/=]{100,}$/.test(l.trim())).pop()?.trim();
  if (!out) return { got: false, where: "" };
  const dest = e2eSuiteDir(stateDir, slug);
  const tmp = mkdtempSync(join(tmpdir(), `pdf-e2e-collect-${slug}-`));
  try {
    const x = await sh(["bash", "-c", `printf %s ${out} | base64 -d | tar xzf - -C ${tmp}`], { timeoutMs: 30_000 });
    if (x.code !== 0) return { got: false, where: "" };
    for (const cand of [
      join(tmp, "screens.json"),
      join(tmp, "tmp/pdf-e2e-out/screens.json"),
      join(tmp, "e2e-out/screens.json"),
    ]) {
      if (existsSync(cand)) await installScreens(cand, stateDir, slug, approve);
    }
    // tar members arrive root-prefixed (`tmp/pdf-e2e-out/tests/home.e2e.ts`,
    // `e2e-out/...`) or repo-relative — suiteRelPath strips the known roots
    // and keeps `tests/` intact
    const got = opts.skipSuite ? false : collectWalk(tmp, dest);
    return { got, where: got ? BOX_AUTHORING_ROOTS.join(", ") : "" };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The shell that checks a walk-authored suite loads: `e2e list` evaluates
 *  e2e.config.ts and collects tests without starting a browser or the product.
 *  A config that fails to load (the removed `defineConfig` import, e2e 0.5+)
 *  makes every later run write no report, which the verify gate can only skip
 *  as infra — so a broken authored suite is refused at install time instead of
 *  silently disabling the gate. Exits non-zero with the runner's own error
 *  framed when a root's config breaks. */
export function authoredSuiteListScript(opts: { roots: string[]; toolchainDir: string; port?: number }): string {
  const nm = join(opts.toolchainDir, "node_modules");
  const port = opts.port ?? 0;
  return [
    `if [ ! -d ${escapeSh(nm)} ]; then echo SUITE_LIST_SKIPPED_NO_TOOLCHAIN; exit 0; fi`,
    `for d in ${opts.roots.map((r) => escapeSh(r)).join(" ")}; do`,
    `  [ -f "$d/e2e.config.ts" ] || continue`,
    `  ( cd "$d" || exit 91`,
    `    ln -sfn ${escapeSh(nm)} node_modules`,
    `    APP_URL=${escapeSh(`http://127.0.0.1:${port}`)} CI=1 npx --no-install e2e list > .pdf-suite-list.log 2>&1`,
    `    rc=$?`,
    `    if [ $rc -ne 0 ]; then`,
    `      echo "SUITE_LIST_FAILED=$d:$rc"`,
    `      echo SUITE_LIST_LOG_BEGIN`,
    `      tail -c 1600 .pdf-suite-list.log 2>/dev/null`,
    `      echo`,
    `      echo SUITE_LIST_LOG_END`,
    `      rm -f .pdf-suite-list.log`,
    `      exit 1`,
    `    fi`,
    `    rm -f .pdf-suite-list.log`,
    `  ) || exit 1`,
    `done`,
    `echo SUITE_LIST_OK`,
  ].join("\n");
}

/** Validate every authored root's e2e config before its files are installed
 *  into factory state. Returns ok:false with the redacted runner detail when
 *  a root's config fails to load. */
export async function validateAuthoredSuite(opts: {
  lane: "host" | "box";
  machineBash?: (script: string, opts?: { timeoutMs?: number }) => Promise<ShRes>;
  roots: string[];
  toolchainDir?: string;
  port?: number;
  setupEnv?: Record<string, string>;
}): Promise<{ ok: boolean; detail?: string }> {
  const script = authoredSuiteListScript({
    roots: opts.roots,
    toolchainDir: opts.toolchainDir ?? (opts.lane === "box" ? boxToolchainDir() : hostToolchainDir()),
    port: opts.port,
  });
  let res: ShRes;
  try {
    if (opts.lane === "box") {
      if (!opts.machineBash) return { ok: false, detail: "no machine transport for suite validation" };
      res = await opts.machineBash(script, { timeoutMs: 90_000 });
    } else {
      res = await sh(["bash", "-c", script], {
        env: agentEnv([], process.env, { always: false }),
        inheritEnv: false,
        timeoutMs: 90_000,
        killGroup: true,
      });
    }
  } catch (e) {
    return { ok: false, detail: `suite validation transport error: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}` };
  }
  if (res.stdout.includes("SUITE_LIST_OK") || res.stdout.includes("SUITE_LIST_SKIPPED_NO_TOOLCHAIN")) return { ok: true };
  let detail = "";
  const begin = res.stdout.indexOf("SUITE_LIST_LOG_BEGIN\n");
  if (begin >= 0) {
    const after = res.stdout.slice(begin + "SUITE_LIST_LOG_BEGIN\n".length);
    const end = after.indexOf("\nSUITE_LIST_LOG_END");
    detail = (end >= 0 ? after.slice(0, end) : after).trim();
  }
  const failed = /SUITE_LIST_FAILED=([^\n]+)/.exec(res.stdout)?.[1];
  if (detail) detail = failed ? `${failed}: ${detail}` : detail;
  else detail = res.stderr.trim() || (failed ? `exit ${failed}` : `exit ${res.code}`);
  const clean = redactTourSecrets(detail, opts.setupEnv).replace(/\s+/g, " ").trim();
  return { ok: false, detail: clean.length > 700 ? `…${clean.slice(-700)}` : clean };
}

/** Boot + bootstrap an acceptance machine at origin/main (the scenario-test
 *  bench's shape — NOT an issue branch). Used by the drain-time PRD walk.
 *  Throws on transport/bootstrap failure. */
export async function bootAcceptanceMachine(cfg: RepoConfig, machine: LapMachineLike, stateDir?: string): Promise<void> {
  await machine.ensure();
  // bootstrap is not an agent stage: keep the acceptance-scoped secrets but
  // never ship MCP config/OAuth tokens with a script that does not invoke pi
  const envFile = buildMachineEnvFile(
    cfg,
    { gates: false, restore: false, stageName: "acceptance", mcp: false, branch: cfg.default_branch, base: cfg.default_branch },
    undefined,
    stateDir
  );
  const boot = await machine.bash(envFile + "\n" + bootstrapScriptFor(cfg, cfg.default_branch, { from: "branch" }), { timeoutMs: 10 * 60_000 });
  if (boot.code !== 0 || !boot.stdout.includes("BOOTSTRAP_OK")) {
    throw new Error(`acceptance machine bootstrap failed: ${(boot.stderr.trim() || boot.stdout.trim()).slice(0, 300)}`);
  }
}

/** The env the authored suite runs under wherever it executes on the VPS
 *  (the host lane of the drain walk) — the agentEnv allowlist, never the
 *  factory's service environment. The suite files are written by an agent
 *  that read live product pages (untrusted data) and are then executed:
 *  agent-influenced code runs under the allowlist, the same rule host-mode
 *  stages follow. PORT/APP_URL are exported by the command itself. */
export function acceptanceSuiteEnv(cfg: RepoConfig, stateDir?: string): Record<string, string> {
  // the suite is a browser test runner, not a web-grounding agent
  return agentEnv(cfg.env.pass_env, undefined, {
    always: false,
    secrets: stateDir ? readDeclaredRepoSecrets(stateDir, cfg) : undefined,
  });
}

export interface SuiteRunResult {
  pass: boolean;
  summary: string;
  report: E2eSummary | null;
  /** tail of the runner's own log — collection errors (NO_TESTS, bad config)
   *  write NO report, so this is the only place the failure names itself */
  logTail?: string;
  /** screenshots copied out of the run (host `.e2e`, or the box's tar) */
  evidenceArtifacts?: EvidenceArtifact[];
  /** artifact collection problems — receipts, never gate failures */
  evidenceNotes?: string[];
  /** the stored + published evidence for this run (the verify path fills it) */
  evidence?: EvidenceBundle;
}

function readReportSafe(suiteDir: string): string {
  try {
    return readFileSync(join(suiteDir, ".e2e", "report.json"), "utf8");
  } catch {
    return "";
  }
}

function readLogTailSafe(suiteDir: string): string {
  try {
    return readFileSync(join(suiteDir, "run.log"), "utf8").replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+/g, " ").trim().slice(-1500);
  } catch {
    return "";
  }
}

/** Fetch ONE image from the box over the exec channel. Per-file is deliberate:
 *  every driver caps stdout at 4 MB, so a tar of eight full-page screenshots
 *  cannot ride one call. The script prints the size first; only files at or
 *  below MAX_BOX_IMAGE_BYTES (base64 stays under the cap) are read. Symlinks
 *  are refused in-box and the magic bytes are checked here. */
async function fetchBoxFile(
  machineBash: (script: string, opts?: { timeoutMs?: number }) => Promise<ShRes>,
  path: string,
  maxBytes = MAX_BOX_IMAGE_BYTES
): Promise<Uint8Array | null> {
  const script = `f=${shQuote(path)}; if [ -f "$f" ] && [ ! -L "$f" ]; then s=$(stat -c %s "$f" 2>/dev/null) || s=; if [ -n "$s" ] && [ "$s" -le ${maxBytes} ]; then echo "SIZE:$s"; base64 -w0 "$f"; fi; fi`;
  const res = await machineBash(script, { timeoutMs: 60_000 });
  const lines = res.stdout.split("\n");
  const sizeLine = lines.find((l) => l.startsWith("SIZE:"));
  if (!sizeLine) return null;
  const size = Number(sizeLine.slice("SIZE:".length));
  if (!Number.isFinite(size) || size <= 0 || size > maxBytes) return null;
  const b64 = lines.filter((l) => l.trim() && !l.startsWith("SIZE:")).join("").trim();
  if (!b64) return null;
  try {
    const bytes = new Uint8Array(Buffer.from(b64, "base64"));
    return bytes.length === size ? bytes : null;
  } catch {
    return null;
  }
}

/** Stage the box's reported screenshots into a regular-file tree the shared
 *  collector can read (the collector re-checks every file). */
async function fetchBoxArtifacts(
  machineBash: (script: string, opts?: { timeoutMs?: number }) => Promise<ShRes>,
  artifacts: EvidenceArtifact[],
  destRoot: string
): Promise<{ fetched: number; notes: string[] }> {
  const notes: string[] = [];
  let fetched = 0;
  for (const a of artifacts) {
    if (a.kind !== "screenshot") continue;
    const rel = safeRelPath(a.path);
    if (!rel) {
      notes.push(`${a.testId}: unsafe artifact path ${a.path}`);
      continue;
    }
    const bytes = await fetchBoxFile(machineBash, join(BOX_SUITE_DIR, ".e2e", rel));
    if (!bytes) {
      notes.push(`${a.testId}: ${rel} missing/symlinked/oversized in the box`);
      continue;
    }
    if (!imageTypeOf(bytes)) {
      notes.push(`${a.testId}: ${rel} is not a PNG/JPEG/WebP image (magic bytes)`);
      continue;
    }
    const dest = join(destRoot, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes);
    fetched++;
  }
  return { fetched, notes };
}

/** Run the authored suite against a product that is ALREADY serving, in
 *  whichever lane the caller is in — the verify gate's afterProbes (the lap's
 *  runtime scenario window, both lanes) and the drain walk's window body.
 *  No scenario lifecycle here: the caller owns setup/start/teardown, so the
 *  product starts once per lap, not once per gate. A missing/failed runner
 *  (rc without a report) is an INFRA signal the caller decides on. */
export async function runSuiteInLane(opts: {
  lane: "host" | "box";
  port: number;
  suiteDir: string;
  timeoutMs: number;
  /** host lane: the allowlist env the suite runs under */
  env?: Record<string, string>;
  /** box lane: the machine's exec channel */
  machineBash?: (script: string, opts?: { timeoutMs?: number }) => Promise<ShRes>;
  /** box lane: the repo's secrets as `export KEY=…` lines, prepended to the
   *  runner command — the machine has no env channel of its own, and an
   *  e2e suite that hits the product's API needs its keys */
  secretsExports?: string;
  /** collect the runner's screenshot artifacts into this evidence run dir */
  evidence?: { runDir: string };
}): Promise<SuiteRunResult> {
  const cmd =
    `export PORT=${opts.port}\n` +
    e2eRunCommand({
      suiteDir: opts.suiteDir,
      toolchainDir: opts.lane === "box" ? boxToolchainDir() : hostToolchainDir(),
      inBox: opts.lane === "box",
    });
  const fullCmd = opts.lane === "box" && opts.secretsExports ? opts.secretsExports + "\n" + cmd : cmd;
  let rc: number | null;
  let report: E2eSummary | null;
  let logTail = "";
  if (opts.lane === "box") {
    // fullCmd, not cmd: the in-box runner has no env channel of its own, so
    // the repo's secrets ride the script prefix (a suite that hits the
    // product's API needs its keys)
    const res = await opts.machineBash!(fullCmd, { timeoutMs: opts.timeoutMs + 60_000 });
    const parsed = parseE2eRunOutput(res.stdout);
    rc = parsed.rc;
    report = parsed.report;
    logTail = parsed.logTail;
  } else {
    const res = await sh(["bash", "-c", cmd], {
      cwd: opts.suiteDir,
      env: opts.env,
      inheritEnv: false,
      timeoutMs: opts.timeoutMs,
      killGroup: true,
    });
    rc = res.code;
    report = parseE2eReport(readReportSafe(opts.suiteDir));
    logTail = readLogTailSafe(opts.suiteDir);
  }
  const evidenceArtifacts: EvidenceArtifact[] = [];
  const evidenceNotes: string[] = [];
  if (opts.evidence && report && report.artifacts.length > 0) {
    let sourceRoot = join(opts.suiteDir, ".e2e");
    let boxDir = "";
    if (opts.lane === "box") {
      // per-file fetch: the drivers' 4 MB stdout cap makes a tar of images
      // unreliable, and a symlink must never ride home
      boxDir = join(opts.evidence.runDir, "box-e2e");
      try {
        const staged = await fetchBoxArtifacts(opts.machineBash!, report.artifacts, boxDir);
        evidenceNotes.push(...staged.notes);
        sourceRoot = boxDir;
        if (staged.fetched === 0) evidenceNotes.push("the box returned no usable artifact images");
      } catch (e) {
        evidenceNotes.push(`could not fetch box artifacts: ${e instanceof Error ? e.message.slice(0, 200) : e}`);
      }
    }
    const collected = collectArtifacts({ sourceRoot, artifacts: report.artifacts, runDir: opts.evidence.runDir });
    evidenceArtifacts.push(...collected.artifacts);
    evidenceNotes.push(...collected.skipped);
    if (boxDir) rmSync(boxDir, { recursive: true, force: true });
  }
  // green requires the suite's OWN exit code too: a nonzero rc with a
  // "passed" report (the runner died after the tests) is infra, not green
  return {
    pass: !!report && report.status === "passed" && rc === 0,
    summary: summarizeE2e(report, rc, logTail),
    report,
    logTail,
    evidenceArtifacts,
    evidenceNotes,
  };
}

// ── the success tour (evidence, never a gate) ───────────────────────────────

export interface TourRoute {
  name: string;
  path: string;
  /** optional agent-browser wait selector before the shot */
  wait_for?: string;
  full_page?: boolean;
}

export interface ScreensConfig {
  routes: TourRoute[];
  /** Optional shell commands run in the tour's agent-browser session before
   *  screenshots — sign in through a dev-login/credentials flow, seed a demo
   *  record, etc. `$BASE_URL` and `$PORT` point at the running product; the
   *  repo's declared secrets are exported too (never pass_env or factory
   *  service credentials). */
  setup?: string;
}

export const screensPath = (stateDir: string, slug: string) => join(stateDir, "repos", slug, "screens.json");

function nameForPath(p: string): string {
  if (!p || p === "/") return "home";
  return p.replace(/^\/+|\/+$/g, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "page";
}

function parseTourRoutes(raw: unknown): TourRoute[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((r: any) => {
    const path = typeof r?.path === "string" ? r.path.trim() : "";
    if (!path.startsWith("/")) return [];
    return [
      {
        name: typeof r?.name === "string" && r.name.trim() ? r.name.trim() : nameForPath(path),
        path,
        wait_for:
          typeof r?.wait_for === "string" && r.wait_for.trim() && !r.wait_for.trim().startsWith("-")
            ? r.wait_for.trim()
            : undefined,
        full_page: typeof r?.full_page === "boolean" ? r.full_page : undefined,
      },
    ];
  });
}

/** Operator/agent-curated routes + optional setup from
 *  state/repos/<slug>/screens.json. Legacy array shape stays supported. */
export function loadScreensConfig(stateDir: string, slug: string): ScreensConfig {
  const p = screensPath(stateDir, slug);
  if (!existsSync(p)) return { routes: [] };
  try {
    const raw = JSON.parse(readFileSync(p, "utf8"));
    if (Array.isArray(raw)) return { routes: parseTourRoutes(raw) };
    if (!raw || typeof raw !== "object") return { routes: [] };
    const obj = raw as { routes?: unknown };
    const setup = screensSetupOf(raw);
    return { routes: parseTourRoutes(obj.routes), ...(setup ? { setup } : {}) };
  } catch {
    return { routes: [] };
  }
}

/** Operator/agent-curated routes from state/repos/<slug>/screens.json. */
export function loadScreens(stateDir: string, slug: string): TourRoute[] {
  return loadScreensConfig(stateDir, slug).routes;
}

/** Best-effort paths out of the scenario probes: they are shell commands, not
 *  structured requests, so only an explicit `127.0.0.1:$PORT/path` (or
 *  localhost:PORT/path) is borrowed — curated screens.json is the reliable
 *  source for SPA routes. */
function probePaths(spec: ScenarioSpec): string[] {
  const out: string[] = [];
  for (const p of spec.probes ?? []) {
    const cmd = p.command ?? "";
    const re = /(?:127\.0\.0\.1|localhost):(?:\$\{?PORT\}?|\d+)(\/[^\s"'`;)]*)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cmd))) {
      const path = m[1].split("?")[0].split("#")[0];
      if (path.startsWith("/")) out.push(path);
    }
  }
  return out;
}

/** Curated screens first, then issue-derived routes (the changed screen is
 *  what the visual gate needs to see), probe paths, readiness and `/`;
 *  deduped by path and capped by acceptance.screens_max. */
export function tourRoutesFor(
  cfg: RepoConfig,
  stateDir: string,
  spec?: ScenarioSpec,
  extraRoutes: TourRoute[] = []
): TourRoute[] {
  const cap = Math.min(Math.max(cfg.acceptance?.screens_max ?? 8, 1), 20);
  const out: TourRoute[] = [];
  const seen = new Set<string>();
  const add = (r: TourRoute) => {
    if (!r.path.startsWith("/") || seen.has(r.path)) return;
    seen.add(r.path);
    out.push(r);
  };
  for (const r of loadScreens(stateDir, cfg.slug)) add(r);
  // issue-derived hints next: the changed route is the evidence the reviewer
  // needs; curated routes still win the cap, guesses never displace them
  for (const r of extraRoutes) add(r);
  if (spec) {
    for (const path of probePaths(spec)) add({ name: nameForPath(path), path });
    if (spec.readiness_path) add({ name: "ready", path: spec.readiness_path });
  }
  add({ name: "home", path: "/" });
  return out.slice(0, cap);
}

const shQuote = (s: string) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const safeFile = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "shot";
const BOX_TOUR_DIR = "/tmp/pdf-evidence-tour";
const TOUR_COORD_KEYS = new Set(["BASE_URL", "PORT"]);

/** Declared product secrets that are safe to export into a tour setup
 *  subshell. Tour coordinates are always set by the factory last, so a
 *  same-named declared secret cannot redirect setup away from the product. */
function tourSetupEnvPairs(setupEnv: Record<string, string> | undefined): [string, string][] {
  return Object.entries(setupEnv ?? {})
    .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !TOUR_COORD_KEYS.has(k))
    .map(([k, v]) => [k, String(v)]);
}

export interface TourScriptOpts {
  baseUrl: string;
  dir: string;
  planned: { route: TourRoute; file: string; viewport: "desktop" | "mobile" }[];
  lane: "host" | "box";
  setup?: string;
  /** declared product secrets only; exported for setup on both lanes (host
   *  through the sh() env option, box through the setup subshell). */
  setupEnv?: Record<string, string>;
  fullPage?: boolean;
  mobile?: boolean;
}

const TOUR_SETUP_DETAIL_BEGIN = "TOUR_SETUP_DETAIL_BEGIN";
const TOUR_SETUP_DETAIL_END = "TOUR_SETUP_DETAIL_END";

/** Redact declared secret values from a setup diagnostic before it reaches a
 *  receipt, evidence manifest, or repair prompt. */
function redactTourSecrets(text: string, setupEnv?: Record<string, string>): string {
  let out = text;
  for (const v of Object.values(setupEnv ?? {})) {
    if (typeof v === "string" && v.length >= 4) out = out.split(v).join("***");
  }
  return out;
}

/** The setup script's combined stderr/stdout tail (from the marker block),
 *  falling back to the transport's stderr, redacted and bounded. */
export function tourSetupDetail(stdout: string, stderr: string, setupEnv?: Record<string, string>): string | undefined {
  let detail = "";
  const b = stdout.indexOf(`${TOUR_SETUP_DETAIL_BEGIN}\n`);
  if (b >= 0) {
    const after = stdout.slice(b + TOUR_SETUP_DETAIL_BEGIN.length + 1);
    const e = after.indexOf(`\n${TOUR_SETUP_DETAIL_END}`);
    detail = (e >= 0 ? after.slice(0, e) : after).trim();
  }
  if (!detail) detail = stderr.trim();
  if (!detail) return undefined;
  const clean = redactTourSecrets(detail, setupEnv).replace(/\s+/g, " ").trim();
  return clean.length > 700 ? `…${clean.slice(-700)}` : clean;
}

/** The setup script block shared by the tour and its pre-install validation.
 *  Output is captured to a temp log so the failure detail can be surfaced, and
 *  a non-zero exit reports its code + merged stdout/stderr tail instead of a
 *  bare failure banner. */
function tourSetupLines(opts: {
  baseUrl: string;
  lane: "host" | "box";
  setup: string;
  setupEnv?: Record<string, string>;
}): string[] {
  const url = new URL(opts.baseUrl);
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  let setupPrefix = "";
  if (opts.lane === "box") {
    // Host lane: BASE_URL/PORT + declared secrets ride the sh() env option;
    // the script stays credential-free. Box lane: declared product secrets +
    // tour coordinates are exported, scoped to the setup subshell so later
    // agent-browser shots don't inherit them. Coordinates go last so a
    // declared secret named BASE_URL/PORT can never redirect setup.
    const exports = [
      ...tourSetupEnvPairs(opts.setupEnv).map(([k, v]) => `${k}=${shQuote(v)}`),
      `BASE_URL=${shQuote(opts.baseUrl)}`,
      `PORT=${shQuote(port)}`,
    ];
    setupPrefix = exports.map((e) => `export ${e}`).join("; ") + "; ";
  }
  return [
    `umask 077`,
    `__tour_log="\${TMPDIR:-/tmp}/pdf-tour-setup-$$.log"`,
    `( ${setupPrefix}bash -e -c ${shQuote(opts.setup.trim())} ) >"$__tour_log" 2>&1`,
    `__tour_rc=$?`,
    `if [ "$__tour_rc" -ne 0 ]; then`,
    `  echo TOUR_SETUP_FAILED`,
    `  echo TOUR_SETUP_RC=$__tour_rc`,
    `  if [ -s "$__tour_log" ]; then echo ${TOUR_SETUP_DETAIL_BEGIN}; tail -c 1600 "$__tour_log"; echo; echo ${TOUR_SETUP_DETAIL_END}; fi`,
    `  rm -f "$__tour_log"`,
    `  exit 0`,
    `fi`,
    `rm -f "$__tour_log"`,
  ];
}

/** Run a screens.json setup against the live product with the exact env the
 *  tour uses (never pass_env or factory credentials) and report the failure
 *  detail. Used to validate a walk-authored screens.json before it can
 *  replace the factory's tour config. */
export async function runTourSetup(opts: {
  baseUrl: string;
  lane: "host" | "box";
  machineBash?: (script: string, opts?: { timeoutMs?: number }) => Promise<ShRes>;
  env?: Record<string, string>;
  setupEnv?: Record<string, string>;
  setup: string;
  timeoutMs?: number;
}): Promise<{ ok: boolean; detail?: string }> {
  const setup = opts.setup.trim();
  if (!setup) return { ok: true };
  const timeoutMs = opts.timeoutMs ?? 90_000;
  const hostDir = opts.lane === "host" ? mkdtempSync(join(tmpdir(), "pdf-tour-setup-")) : "";
  const dir = opts.lane === "box" ? BOX_TOUR_DIR : hostDir;
  const script = [
    `mkdir -p ${shQuote(dir)}`,
    ...tourSetupLines({ baseUrl: opts.baseUrl, lane: opts.lane, setup, setupEnv: opts.setupEnv }),
    `echo TOUR_SETUP_OK`,
  ].join("\n");
  try {
    let res: ShRes;
    if (opts.lane === "box") {
      if (!opts.machineBash) return { ok: false, detail: "no machine transport for setup validation" };
      res = await opts.machineBash(script, { timeoutMs });
    } else {
      res = await sh(["bash", "-c", script], {
        env: hostTourEnv({ baseUrl: opts.baseUrl, env: opts.env, setupEnv: opts.setupEnv }),
        inheritEnv: false,
        timeoutMs,
        killGroup: true,
      });
    }
    if (res.stdout.includes("TOUR_SETUP_OK") && !res.stdout.includes("TOUR_SETUP_FAILED")) return { ok: true };
    if (res.timedOut) return { ok: false, detail: `setup timed out after ${Math.round(timeoutMs / 1000)}s` };
    const rc = /TOUR_SETUP_RC=(\d+)/.exec(res.stdout)?.[1];
    const detail = tourSetupDetail(res.stdout, res.stderr, opts.setupEnv);
    return { ok: false, detail: [rc ? `exit ${rc}` : "", detail].filter(Boolean).join(": ") || undefined };
  } catch (e) {
    return { ok: false, detail: `setup transport error: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}` };
  } finally {
    if (hostDir) rmSync(hostDir, { recursive: true, force: true });
  }
}

/** The host-lane env for setup: system allowlist + declared product secrets +
 *  tour coordinates (never pass_env/model/GitHub credentials). */
function hostTourEnv(opts: { baseUrl: string; env?: Record<string, string>; setupEnv?: Record<string, string> }): Record<string, string> {
  const url = new URL(opts.baseUrl);
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return {
    ...agentEnv([], opts.env ?? process.env, { always: false }),
    ...Object.fromEntries(tourSetupEnvPairs(opts.setupEnv)),
    BASE_URL: opts.baseUrl,
    PORT: port,
  };
}

/** Pure script builder for captureTour — exported so tests can assert that
 *  no credentials are embedded in the script unless a box-lane setup exists. */
export function buildTourScript(opts: TourScriptOpts): string {
  const fullPage = opts.fullPage !== false;
  const setup = opts.setup?.trim();
  const lines = [
    `command -v agent-browser >/dev/null 2>&1 || { echo TOUR_NO_BROWSER; exit 0; }`,
    `mkdir -p ${shQuote(opts.dir)}`,
    `shot() {`,
    `  __u="$1"; __f="$2"; __w="$3"; __full="$4"`,
    `  if timeout 30 agent-browser open "$__u" >/dev/null 2>&1; then`,
    `    if [ -n "$__w" ]; then timeout 30 agent-browser wait "$__w" >/dev/null 2>&1 || true; fi`,
    `    if [ "$__full" = "1" ]; then timeout 60 agent-browser screenshot "$__f" --full >/dev/null 2>&1 || echo "TOUR_FAIL $__u"; else timeout 60 agent-browser screenshot "$__f" >/dev/null 2>&1 || echo "TOUR_FAIL $__u"; fi`,
    `  else echo "TOUR_FAIL $__u"; fi`,
    `}`,
    `agent-browser set viewport 1280 720 >/dev/null 2>&1 || true`,
  ];
  if (setup) {
    lines.push(...tourSetupLines({ baseUrl: opts.baseUrl, lane: opts.lane, setup, setupEnv: opts.setupEnv }));
  }
  for (const p of opts.planned.filter((x) => x.viewport === "desktop")) {
    const target = `${opts.baseUrl}${p.route.path}`;
    const full = p.route.full_page ?? fullPage;
    lines.push(`shot ${shQuote(target)} ${shQuote(join(opts.dir, p.file))} ${shQuote(p.route.wait_for ?? "")} ${full ? "1" : "0"}`);
  }
  if (opts.mobile) {
    lines.push(`agent-browser set viewport 390 844 >/dev/null 2>&1 || true`);
    for (const p of opts.planned.filter((x) => x.viewport === "mobile")) {
      const target = `${opts.baseUrl}${p.route.path}`;
      const full = p.route.full_page ?? fullPage;
      lines.push(`shot ${shQuote(target)} ${shQuote(join(opts.dir, p.file))} ${shQuote(p.route.wait_for ?? "")} ${full ? "1" : "0"}`);
    }
  }
  return lines.join("\n");
}

/**
 * Screenshot the product's key routes with agent-browser, in the lane the
 * suite just ran in. Every failure is per-shot and non-fatal: these images
 * are evidence for a human reviewer, not a gate. Returns the shots it
 * actually captured.
 */
export async function captureTour(opts: {
  routes: TourRoute[];
  /** http://127.0.0.1:<port> of the product the scenario window is serving */
  baseUrl: string;
  /** host-lane output directory (the evidence run's tour/ dir) */
  outDir: string;
  lane: "host" | "box";
  machineBash?: (script: string, opts?: { timeoutMs?: number }) => Promise<ShRes>;
  /** host-lane base env (PATH/HOME etc); only the system allowlist + declared
   *  setup secrets + tour coordinates reach the setup script, never pass_env */
  env?: Record<string, string>;
  /** declared product secrets for the setup script (both lanes) */
  setupEnv?: Record<string, string>;
  /** optional shell commands run in the same agent-browser session before
   *  the screenshots (screens.json `setup`); $BASE_URL and $PORT are set */
  setup?: string;
  timeoutMs?: number;
  fullPage?: boolean;
  mobile?: boolean;
}): Promise<{ shots: EvidenceShot[]; skipped: string[]; note?: string }> {
  if (opts.routes.length === 0) return { shots: [], skipped: [], note: "no routes to tour" };
  const box = opts.lane === "box";
  const dir = box ? BOX_TOUR_DIR : opts.outDir;
  const mobile = !!opts.mobile;
  const fullPage = opts.fullPage !== false;
  const planned: { route: TourRoute; file: string; viewport: "desktop" | "mobile" }[] = [];
  opts.routes.forEach((route, i) => {
    const base = `${String(i + 1).padStart(2, "0")}-${safeFile(route.name)}`;
    planned.push({ route, file: `${base}.png`, viewport: "desktop" });
    if (mobile) planned.push({ route, file: `${base}-mobile.png`, viewport: "mobile" });
  });

  const script = buildTourScript({
    baseUrl: opts.baseUrl,
    dir,
    planned,
    lane: opts.lane,
    setup: opts.setup,
    setupEnv: opts.setupEnv,
    fullPage,
    mobile,
  });

  let stdout = "";
  let stderr = "";
  try {
    if (box) {
      const res = await opts.machineBash!(script, { timeoutMs: opts.timeoutMs ?? 180_000 });
      stdout = res.stdout;
      stderr = res.stderr;
      if (!stdout.includes("TOUR_NO_BROWSER") && !stdout.includes("TOUR_SETUP_FAILED")) {
        // per-file fetch: the 4 MB stdout cap cannot carry a tar of full-page
        // shots, and readRegularFile refuses anything but a real image
        mkdirSync(opts.outDir, { recursive: true });
        for (const p of planned) {
          const bytes = await fetchBoxFile(opts.machineBash!, join(BOX_TOUR_DIR, p.file));
          if (!bytes || !imageTypeOf(bytes)) continue;
          const dest = join(opts.outDir, p.file);
          mkdirSync(dirname(dest), { recursive: true });
          writeFileSync(dest, bytes);
        }
      }
    } else {
      // Host parity with the box lane: keep only the system allowlist from
      // opts.env (PATH/HOME/etc), overlay declared product secrets, and set
      // tour coordinates last. pass_env/model/GitHub credentials never reach
      // an agent-authored setup script.
      const res = await sh(["bash", "-c", script], {
        // declared setup secrets + coordinates travel via process env, never argv
        env: hostTourEnv({ baseUrl: opts.baseUrl, env: opts.env, setupEnv: opts.setupEnv }),
        inheritEnv: false,
        timeoutMs: opts.timeoutMs ?? 180_000,
        killGroup: true,
      });
      stdout = res.stdout;
      stderr = res.stderr;
    }
  } catch (e) {
    return { shots: [], skipped: [], note: `tour transport error: ${e instanceof Error ? e.message.slice(0, 200) : e}` };
  }
  if (stdout.includes("TOUR_NO_BROWSER")) return { shots: [], skipped: [], note: "agent-browser is not installed in this lane" };
  if (stdout.includes("TOUR_SETUP_FAILED")) {
    const rc = /TOUR_SETUP_RC=(\d+)/.exec(stdout)?.[1];
    const detail = tourSetupDetail(stdout, stderr, opts.setupEnv);
    return {
      shots: [],
      skipped: [],
      note: `tour setup failed (screens.json setup script exited non-zero${rc ? `, exit ${rc}` : ""})${detail ? `: ${detail}` : ""}`,
    };
  }

  mkdirSync(opts.outDir, { recursive: true });
  const shots: EvidenceShot[] = [];
  const skipped: string[] = [];
  for (const p of planned) {
    const file = join(opts.outDir, p.file);
    const bytes = readRegularFile(file);
    if (!bytes || !imageTypeOf(bytes)) {
      skipped.push(`${p.route.path} (${p.viewport})`);
      continue;
    }
    shots.push({
      route: p.route.path,
      name: p.route.name,
      path: `tour/${p.file}`,
      viewport: p.viewport,
      bytes: bytes.length,
    });
  }
  const note = skipped.length > 0 ? `some tour shots failed: ${skipped.slice(0, 4).join(", ")}` : undefined;
  return { shots, skipped, note };
}

export interface AcceptanceDeps {
  stateDir: string;
  gh: GhApi;
  /** stage rows (lap_id 0) record every acceptance walk like any stage */
  ledger: Ledger;
  /** host/compose lane: the tick's stage runner (makeCallStage) */
  callStage?: CallStageFn;
  /** machine lane: boots the acceptance machine per env.mode (tick's
   *  openMachine dispatch, issue 0) */
  openMachine?: (cfg: RepoConfig, log: (m: string) => void) => LapMachineLike;
  log: (m: string) => void;
}

export interface AcceptanceResult {
  ran: boolean;
  pass?: boolean;
  /** why the walk did not run (cap, no PRD, already green) — receipt text */
  reason?: string;
  summary?: string;
  filed: { issue: number; title: string }[];
  suite?: SuiteRunResult | null;
}

export function buildAcceptancePrompt(
  cfg: RepoConfig,
  o: {
    prd: string;
    url: string;
    suiteSummary: string;
    outDir: string;
    authoring: boolean;
    inBox: boolean;
    agentsDoc?: string | null;
  }
): string {
  const agentsDoc = formatAgentsDocForPrompt(o.agentsDoc);
  const mcpNote = mcpPromptNote();
  return [
    `# PRD acceptance walk — ${cfg.repo}`,
    "",
    `The product is running at ${o.url} (served from ${cfg.default_branch}; do not start or stop it).`,
    "",
    `## The PRD (the delivery contract — judge EVERY deliverable below against the live product)`,
    "",
    o.prd.slice(0, 60_000),
    "",
    `## Design baseline`,
    "",
    `Read \`DESIGN.md\` at the repo root when present — it is the project's PRD-derived visual source of truth (visual direction, color tokens, typography, layout/spacing, components, motion, responsive, Do/Don't). Judge visible UI against both it and the PRD's design direction; record a gap when the live UI contradicts it or a web product has no DESIGN.md.`,
    "",
    ...(mcpNote ? [`## MCP tools`, "", mcpNote, ""] : []),
    ...(agentsDoc
      ? [
          `## Repo operating rules (AGENTS.md)`,
          "",
          `The repository's committed operating manual — follow its build/test/run commands, module boundaries and conventions while walking the product; the PRD remains the delivery contract.`,
          "",
          agentsDoc,
          "",
        ]
      : []),
    `## Stored e2e suite`,
    "",
    o.authoring
      ? `No suite exists yet. AUTHOR one this run: write e2e tests (the \`e2e\` framework; a toolchain is installed — create \`package.json\` with {"type":"module"}, symlink the toolchain's node_modules with \`ln -sfn ${o.inBox ? boxToolchainDir() : hostToolchainDir()}/node_modules node_modules\`, add an \`e2e.config.ts\` whose target app.url reads process.env.APP_URL) into: ${o.outDir}. The config MUST default-export the object with \`satisfies E2EConfig\` (never \`defineConfig\` — removed in e2e 0.5; importing it fails config load with CONFIG_LOAD_FAILED and the run writes no report):
\`\`\`ts
${E2E_CONFIG_SHAPE}
\`\`\`
LAYOUT IS LOAD-BEARING: the framework's default test glob is \`tests/**/*.e2e.ts\` — put test files under a \`tests/\` subdirectory of the suite dir (files at the suite root collect nothing and the run errors NO_TESTS); \`e2e.config.ts\` sits at the suite root.`
      : `Last deterministic run: ${o.suiteSummary}. Extend or correct it in ${o.outDir} if it is stale against today's PRD — never delete tests to make a run pass. Keep the layout: tests under \`tests/\`, config at the suite root, default-exported with \`satisfies E2EConfig\` (never \`defineConfig\` — removed in e2e 0.5 and the run then writes no report).`,
    "",
    `## Success tour routes`,
    "",
    `The factory screenshots the product's key pages for the PR evidence. If the PRD names pages the scenario probes do not cover — or if key screens sit behind a login — also write a \`screens.json\` into ${o.outDir}. It is either the legacy array [{"name":"checkout","path":"/checkout","wait_for":"main"}] or an object {"setup":"<shell commands>","routes":[...]}. \`setup\` runs in the tour's agent-browser session before the screenshots with \`$BASE_URL\` and \`$PORT\` set (and the repo's declared secrets in the environment — put credentials in \`secrets\`, not \`pass_env\`) — use it to sign in (e.g. open a dev-login route or fill the login form with a seeded account) so protected screens like /dashboard or /app are captured as the real UI instead of the login redirect. Never hardcode credential values in screens.json; reference environment variables. The factory runs \`setup\` against the live product before accepting the file and rejects it (keeping the previous screens.json) if any command exits non-zero — keep it minimal, deterministic and idempotent. path must start with /; wait_for and full_page are optional. The factory stores it in factory state and tours those routes on every green run.`,
    "",
    renderRequiredSkills(cfg, { title: "PRD acceptance walk", body: "" }, "acceptance"),
    "",
    `## Output contract (your final message — parseable, no extra prose after it)`,
    "",
    "After walking every PRD deliverable, end your final message EXACTLY with:",
    "",
    "```",
    "GAPS:",
    "- <requirement from the PRD> :: <what is missing or wrong> :: major|minor :: <how you reproduced it>",
    "...",
    "VERDICT: DELIVERED   (only when the live product delivers every PRD requirement)",
    "```",
    "",
    "The GAPS section lists what the product does NOT deliver (omit it entirely when everything is delivered, but always end with a VERDICT line). Severity major = a PRD deliverable the build lacks or breaks; minor = polish/edge behavior.",
  ].join("\n");
}

/** The acceptance window body, run by the scenario runners' onReady seam
 *  while the product is up: suite (in place, no nested window), then the
 *  walk agent stage, then collection of authored files. Returns the agent's
 *  final text for verdict parsing; throws on transport/stage failure. */
async function acceptanceWindow(
  cfg: RepoConfig,
  deps: AcceptanceDeps,
  args: {
    port: number;
    prd: string;
    machine: LapMachineLike | null;
    cwd: string;
    /** evidence run dir (walk screenshots); absent = no evidence collection */
    runDir?: string;
    routes?: TourRoute[];
    head?: string;
  }
): Promise<string> {
  const stateDir = deps.stateDir;
  const slug = cfg.slug;
  // 1. deterministic suite first — its results feed the agent's judgment
  const suiteExisted = e2eSuiteExists(stateDir, slug);
  let suiteSummary = "no authored suite yet — the walk authors one";
  if (suiteExisted) {
    const suite = await runSuiteInLane({
      lane: args.machine ? "box" : "host",
      port: args.port,
      suiteDir: args.machine ? BOX_SUITE_DIR : e2eSuiteDir(stateDir, slug),
      timeoutMs: (cfg.acceptance?.e2e_minutes ?? 10) * 60_000,
      env: args.machine ? undefined : acceptanceSuiteEnv(cfg, stateDir),
      machineBash: args.machine ? (script, o) => args.machine!.bash(script, o) : undefined,
      secretsExports: args.machine ? renderSecretExports(readDeclaredRepoSecrets(stateDir, cfg), escapeSh) : undefined,
      evidence: args.runDir ? { runDir: args.runDir } : undefined,
    });
    suiteSummary = suite.summary;
    deps.log(`acceptance suite: ${suiteSummary}`);
    if (args.runDir) {
      const notes = [...(suite.evidenceNotes ?? [])];
      let shots: EvidenceShot[] = [];
      if (suite.pass && cfg.acceptance?.screens !== false) {
        try {
          const tour = await captureTour({
            routes: args.routes ?? tourRoutesFor(cfg, stateDir),
            baseUrl: `http://127.0.0.1:${args.port}`,
            outDir: join(args.runDir, "tour"),
            lane: args.machine ? "box" : "host",
            machineBash: args.machine ? (script, o) => args.machine!.bash(script, o) : undefined,
            env: args.machine ? undefined : acceptanceSuiteEnv(cfg, stateDir),
            setupEnv: readDeclaredRepoSecrets(stateDir, cfg),
            setup: loadScreensConfig(stateDir, slug).setup,
            fullPage: cfg.acceptance?.screens_full_page !== false,
            mobile: !!cfg.acceptance?.screens_mobile,
          });
          shots = tour.shots;
          if (tour.note) notes.push(tour.note);
        } catch (e) {
          notes.push(`tour failed: ${e instanceof Error ? e.message.slice(0, 200) : e}`);
        }
      }
      try {
        const manifest: EvidenceManifest = {
          schema: 1,
          slug,
          run: basename(args.runDir),
          kind: "acceptance",
          head: args.head,
          at: new Date().toISOString(),
          suite: suite.report,
          artifacts: suite.evidenceArtifacts ?? [],
          tour: shots,
          notes,
        };
        finalizeEvidence(args.runDir, manifest);
        pruneEvidence(stateDir, slug);
      } catch (e) {
        deps.log(`evidence write failed (walk unaffected): ${e instanceof Error ? e.message.slice(0, 200) : e}`);
      }
    }
  }

  // 2. the walk agent stage (recorded in stage_runs with lap_id 0)
  const ledgerRow = deps.ledger.startStage(cfg.repo, 0, 0, "acceptance", 1, "acceptance");
  const outDir = args.machine ? "/tmp/pdf-e2e-out" : join(args.cwd, "e2e-out");
  const agentsDoc = readAgentsDocFrom(
    args.machine ? [sourceDir(stateDir, slug)] : [args.cwd, sourceDir(stateDir, slug)],
    (p, e) =>
      deps.log(
        `AGENTS.md read failed (${p}): ${e instanceof Error ? e.message : String(e)} — continuing without the operating rules`
      )
  )?.content ?? null;
  const prompt = buildAcceptancePrompt(cfg, {
    prd: args.prd,
    url: `http://127.0.0.1:${args.port}`,
    suiteSummary,
    outDir,
    authoring: !suiteExisted,
    inBox: !!args.machine,
    agentsDoc,
  });
  const tried = (r: MachineStageResult | { modelsTried: { spec: ModelSpec; outcome: string }[] }) =>
    JSON.stringify(r.modelsTried?.map((t) => `${t.spec.provider}/${t.spec.model}:${t.outcome}`) ?? []);
  const record = (exit: string, tokens: any, error: string | null, modelsTried: string) =>
    deps.ledger.endStage(ledgerRow, exit, tokens, error, modelsTried);

  const models: StageModels = resolveModels(cfg, "acceptance");
  const tools = [...cfg.pi.tools, ...mcpStageToolEntries()];
  const timeoutMs = (cfg.acceptance?.prd_minutes ?? 25) * 60_000;
  const res = args.machine
    ? await args.machine.callStage("acceptance", { models, prompt, systemPrompt: ACCEPTANCE_SYSTEM, tools, timeoutMs })
    : await deps.callStage!("acceptance", {
        models,
        prompt,
        systemPrompt: ACCEPTANCE_SYSTEM,
        tools,
        cwd: args.cwd,
        sessionDir: join(stateDir, "repos", slug, "issues", "acceptance", "sessions"),
        name: `pdf-${slug}-accept`,
        timeoutMs,
      });
  const usageOf = () => ("usage" in res.outcome ? res.outcome.usage ?? null : null);
  if (res.outcome.kind !== "ok") {
    const error = res.outcome.kind === "timeout" ? "acceptance stage timed out" : String((res.outcome as any).error ?? res.outcome.kind);
    record(res.outcome.kind === "timeout" ? "timeout" : "error", usageOf(), error, tried(res));
    throw new Error(`acceptance stage failed: ${error}`);
  }
  record("ok", res.outcome.usage, null, tried(res));
  deps.log(`acceptance walk stage ok (${res.outcome.usage?.output_tokens ?? 0} out tokens)`);

  // 3. validate + collect the authored suite files. A walk-authored
  // screens.json whose setup fails against the live product is rejected
  // (the existing curated tour config stays in place): installing it would
  // fail every later visual gate with operator-owned state the implementer
  // cannot see or fix.
  const setupSecrets = readDeclaredRepoSecrets(stateDir, cfg);
  const approveScreens: ScreensApprove = async (raw: unknown) => {
    const setup = screensSetupOf(raw);
    if (!setup) return true;
    const probe = await runTourSetup({
      baseUrl: `http://127.0.0.1:${args.port}`,
      lane: args.machine ? "box" : "host",
      machineBash: args.machine ? (script, o) => args.machine!.bash(script, o) : undefined,
      env: args.machine ? undefined : acceptanceSuiteEnv(cfg, stateDir),
      setupEnv: setupSecrets,
      setup,
    });
    if (probe.ok) return true;
    const msg =
      `acceptance: walk-authored screens.json setup FAILED against the live product — keeping the existing tour config` +
      `${probe.detail ? `: ${probe.detail}` : ""}`;
    deps.log(msg);
    receipt(stateDir, msg, slug);
    return false;
  };
  // A walk-authored suite whose config does not load would silently disable
  // the e2e gate on every later lap (the runner writes no report). Validate
  // it against the real e2e CLI first; a broken suite is not installed, the
  // existing suite (if any) stays in place, and the receipt names the cause.
  const suiteCheck = await validateAuthoredSuite({
    lane: args.machine ? "box" : "host",
    machineBash: args.machine ? (script, o) => args.machine!.bash(script, o) : undefined,
    roots: args.machine ? BOX_AUTHORING_ROOTS : [outDir],
    toolchainDir: args.machine ? boxToolchainDir() : hostToolchainDir(),
    port: args.port,
    setupEnv: setupSecrets,
  });
  if (!suiteCheck.ok) {
    const msg =
      `acceptance: walk-authored e2e suite FAILED to load — keeping the existing suite` +
      `${suiteCheck.detail ? `: ${suiteCheck.detail}` : ""}`;
    deps.log(msg);
    receipt(stateDir, msg, slug);
  }
  if (args.machine) {
    const got = await collectSuiteFromBox(args.machine, stateDir, slug, approveScreens, { skipSuite: !suiteCheck.ok });
    if (got.got) deps.log("acceptance: authored suite files collected from the box into factory state");
  } else if (await collectFromHostDir(outDir, stateDir, slug, approveScreens, { skipSuite: !suiteCheck.ok })) {
    deps.log("acceptance: authored suite files stored in factory state");
  }
  // an authoring walk that produced no suite is SILENT only once — the gate
  // would stay skipped forever on a repo whose walks keep passing without
  // authoring, so receipt it loudly every time it happens
  if (!suiteExisted && !e2eSuiteExists(stateDir, slug)) {
    const searched = args.machine ? `the box's ${BOX_AUTHORING_ROOTS.join(", ")}` : outDir;
    receipt(
      stateDir,
      `acceptance: authoring was expected but no suite files landed in factory state (searched ${searched}) — the verify gate stays skipped until a walk authors one`,
      slug
    );
  }
  return res.outcome.text;
}

/** The drain-time PRD acceptance walk. Best-effort by contract: every
 *  transport/platform failure is receipted and returned, never thrown into
 *  the tick's lap. */
export async function runPrdAcceptance(cfg: RepoConfig, deps: AcceptanceDeps, opts: { force?: boolean } = {}): Promise<AcceptanceResult> {
  const { stateDir } = deps;
  const slug = cfg.slug;
  const filed: { issue: number; title: string }[] = [];
  const prd = readPrdSafe(stateDir, slug);
  if (!prd) return { ran: false, filed, reason: "no prd.md stored (slice a backlog or POST /repos/<slug>/prd first)" };

  const st = readAcceptanceState(stateDir, slug);
  let mainHead = "";
  try {
    const src = await ensureSource(stateDir, cfg);
    mainHead = (await sh(["git", "-C", src, "rev-parse", `origin/${cfg.default_branch}`], { timeoutMs: 30_000 })).stdout.trim();
  } catch (e) {
    return { ran: false, filed, reason: `could not resolve origin/${cfg.default_branch}: ${e instanceof Error ? e.message.slice(0, 150) : e}` };
  }
  if (!opts.force && st.last?.status === "pass" && st.last.main_head === mainHead && st.last.gen === st.gen) {
    return { ran: false, filed, reason: `already DELIVERED on this main (${mainHead.slice(0, 12)}) for backlog generation ${st.gen}` };
  }
  if (!opts.force && acceptanceRunsToday(stateDir, slug) >= ACCEPTANCE_DAILY_CAP) {
    return { ran: false, filed, reason: `daily acceptance cap (${ACCEPTANCE_DAILY_CAP}) reached — the next drain retries` };
  }
  const machineMode = isMachineMode(cfg.env.mode);
  if (machineMode && !deps.openMachine) return { ran: false, filed, reason: "machine mode but no openMachine dep (internal wiring bug)" };
  if (!machineMode && !deps.callStage) return { ran: false, filed, reason: "host mode but no callStage dep (internal wiring bug)" };
  if (!cfg.scenario.runtime) return { ran: false, filed, reason: "no runtime scenario configured — the walk cannot serve the product" };
  const runtimeFile = cfg.scenario.runtime;

  recordAcceptanceRun(stateDir, slug);
  let machine: LapMachineLike | null = null;
  let scratchRoot = "";
  // the window's final agent text — the verdict source. The onReady seam
  // communicates pass/fail by return value, so the text rides a holder.
  const holder: { text: string } = { text: "" };
  // the walk's visual evidence: suite artifacts + the success tour, stored
  // outside the repo like every other acceptance artifact
  const evidenceRun = newEvidenceRun("acceptance");
  const runDir = evidenceDir(stateDir, slug, evidenceRun);
  // the walk's machine is issue-0: the marker is its only janitor protection
  return withAcceptanceMarker(stateDir, slug, async () => {
    try {
      const spec = loadScenario(join(stateDir, "repos", slug, runtimeFile));
      spec.port = resolveScenarioPort(spec, cfg.scenario.ports);
      const routes = tourRoutesFor(cfg, stateDir, spec);

      if (machineMode) {
        machine = deps.openMachine!(cfg, (m) => deps.log(m));
        // the clone lands on origin/main (the scenario-test bench's shape),
        // NOT an issue branch — then the suite ships before the window opens
        await bootAcceptanceMachine(cfg, machine, stateDir);
        if (e2eSuiteExists(stateDir, slug)) await shipSuiteInBox(machine, e2eSuiteDir(stateDir, slug), BOX_SUITE_DIR);
        const target = {
          bash: (script: string, t?: number) => machine!.bash(script, { timeoutMs: t }),
          repoDir: repoDirFor(cfg),
        };
        const result = await runScenarioInMachine({ ...spec, probes: [] }, target, {
          readinessSeconds: cfg.timeouts.readiness_seconds,
          defaultProbeMs: cfg.timeouts.probe_ms,
          key: `${slug}-accept`,
          reservedPorts: cfg.scenario.ports,
          // the product in the box boots with the repo's own credentials
          secrets: readDeclaredRepoSecrets(stateDir, cfg),
          onReady: async ({ port }) => {
            holder.text = await acceptanceWindow(cfg, deps, { port, prd, machine, cwd: target.repoDir, runDir, routes, head: mainHead });
            return null; // the window's own verdict is parsed below; never fail the window here
          },
        });
        if (!result.pass && result.error) throw new Error(`acceptance window failed: ${result.error}`);
      } else {
        scratchRoot = mkdtempSync(join(tmpdir(), `pdf-accept-${slug}-`));
        const src = sourceDir(stateDir, slug);
        const wt = join(scratchRoot, "wt");
        const add = await sh(["git", "-C", src, "worktree", "add", "--detach", wt, `origin/${cfg.default_branch}`], { timeoutMs: 120_000 });
        if (add.code !== 0) throw new Error(`could not worktree merged main: ${add.stderr.trim().slice(0, 200)}`);
        const envBuild =
          cfg.env.mode === "compose"
            ? buildStageCmd(cfg, wt, stateDir, `pdf-${slug}-accept`, {
                extraEnv: { PORT: String(spec.port), WORKTREE: wt },
                publishPorts: true,
              })
            : undefined;
        try {
          const result = await runScenario({ ...spec, probes: [] }, join(scratchRoot, "scratch"), {
            readinessSeconds: cfg.timeouts.readiness_seconds,
            defaultProbeMs: cfg.timeouts.probe_ms,
            worktree: wt,
            preClean: `pdf-${slug}-`,
            passEnv: cfg.env.pass_env,
            secrets: readDeclaredRepoSecrets(stateDir, cfg),
            wrap: envBuild ? { argvPrefix: envBuild.argvPrefix, cleanup: () => sh(envBuild.cleanup!, { timeoutMs: 20000 }) } : undefined,
            onReady: async ({ port }) => {
              holder.text = await acceptanceWindow(cfg, deps, { port, prd, machine: null, cwd: wt, runDir, routes, head: mainHead });
              return null;
            },
          });
          if (!result.pass && result.error) throw new Error(`acceptance window failed: ${result.error}`);
        } finally {
          await sh(["git", "-C", src, "worktree", "remove", "--force", wt], { timeoutMs: 60_000 });
        }
      }

      // ── verdict + filing (fail closed on an unparsable walk) ──
      // the walk's full narration is the only evidence trail for what the
      // agent did (machine-lane sessions die with the box, and the verdict
      // summary is one line) — persist it BEFORE parsing so even an
      // unparsable or empty-verdict walk leaves its text behind
      if (holder.text) {
        const walkLog = join(stateDir, "repos", slug, `acceptance-walk-${new Date().toISOString().replace(/[:.]/g, "-")}.log`);
        try {
          writeFileSync(walkLog, holder.text);
          receipt(stateDir, `acceptance walk narration: ${walkLog}`, slug);
        } catch {}
      }
      const verdict = parseAcceptanceVerdict(holder.text);
      if (verdict.delivered === null) {
        const last: AcceptanceLast = {
          status: "fail",
          main_head: mainHead,
          gen: st.gen,
          at: new Date().toISOString(),
          summary: "acceptance walk produced no parsable verdict (VERDICT/GAPS missing) — no gaps filed, fail closed",
        };
        writeAcceptanceState(stateDir, slug, { ...readAcceptanceState(stateDir, slug), last });
        return { ran: true, pass: false, summary: last.summary, filed };
      }
      for (const g of verdict.gaps) {
        const items = [
          {
            title: `[prd-gap] ${g.requirement.slice(0, 120)}`,
            body: [
              `Requirement (from the PRD): ${g.requirement}`,
              "",
              `What is missing or wrong: ${g.gap}`,
              g.repro ? `\nReproduction: ${g.repro}` : "",
              "",
              `Severity: ${g.severity === "minor" ? "minor — polish/edge; deferred until the product backlog drains" : "major — a PRD deliverable the current build does not deliver"}`,
              "",
              `Found by the drain-time PRD acceptance walk on origin/${cfg.default_branch} (${mainHead.slice(0, 12)}, backlog generation ${st.gen}).`,
              "",
              "This issue is a build order like any other: plan from the requirement, implement, keep every gate green. The acceptance walk re-runs when the backlog drains again.",
              "",
              `Not going to build it? Close with the \`${WONTFIX_LABEL}\` label and the walk will not re-file this gap. A close without the label suppresses nothing.`,
            ]
              .filter(Boolean)
              .join("\n"),
            labels: [PRD_GAP_LABEL, ...(g.severity === "minor" ? ["minor"] : [])],
            labelDescriptions: {
              [PRD_GAP_LABEL]: "PRD deliverable gap found by the acceptance walk",
              minor: "minor gap — deferred until the product backlog drains",
            },
          },
        ];
        filed.push(...(await fileFactoryIssues(stateDir, slug, deps.gh, items, { via: "prd acceptance", dedupeWontfix: true })));
      }
      const pass = verdict.delivered && verdict.gaps.length === 0;
      const last: AcceptanceLast = {
        status: pass ? "pass" : "fail",
        main_head: mainHead,
        gen: st.gen,
        at: new Date().toISOString(),
        summary: pass
          ? `prd acceptance: DELIVERED (all PRD requirements verified against the live product)`
          : `prd acceptance: ${verdict.gaps.length} gap(s) filed (${verdict.gaps.filter((g) => g.severity === "major").length} major)`,
      };
      writeAcceptanceState(stateDir, slug, { ...readAcceptanceState(stateDir, slug), last });
      receipt(stateDir, `acceptance walk: ${last.summary}${filed.length ? ` — filed ${filed.length} issue(s)` : ""}`, slug);
      return { ran: true, pass, summary: last.summary, filed };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      receipt(stateDir, `acceptance walk errored (nothing filed): ${msg.slice(0, 300)}`, slug);
      return { ran: true, pass: false, summary: `walk errored: ${msg.slice(0, 200)}`, filed, reason: "error" };
    } finally {
      if (machine) await machine.destroy().catch(() => {});
      if (scratchRoot) rmSync(scratchRoot, { recursive: true, force: true });
    }
  });
}

function readPrdSafe(stateDir: string, slug: string): string | null {
  try {
    return readFileSync(prdPath(stateDir, slug), "utf8");
  } catch {
    return null;
  }
}
