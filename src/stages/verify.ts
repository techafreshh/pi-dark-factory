import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GhApi, } from "../gh";
import { waitChecks } from "../gh";
import { buildStageCmd } from "../env";
import { sh } from "../sh";
import { branchName } from "./intake";
import { changedPaths, changedPathsFromRef, changedText, changedTextFromRef, issueDir, lockfileOnly, sourceDir, withSourceLock } from "../gitws";
import { loadScenario, resolveScenarioPort, runScenario, runScenarioInMachine, type ScenarioResult } from "../scenario";
import { repoDirFor, escapeSh } from "../machine";
import { findSecretValuesInAddedLines, readDeclaredRepoSecrets, renderSecretExports } from "../secrets";
import { e2eSuiteExists } from "../acceptance-state";
import { runSuiteInLane, shipSuiteInBox, captureTour, tourRoutesFor, loadScreensConfig, BOX_SUITE_DIR, acceptanceSuiteEnv, type E2eSummary, type SuiteRunResult } from "./acceptance";
import { evidenceDir, finalizeEvidence, newEvidenceRun, pruneEvidence, publishEvidence, type EvidenceBundle, type EvidenceManifest, type EvidenceShot } from "../evidence";
import { runSecurityScan, mayFileSecurityFindings, type SecurityScanResult } from "../security";
import { repoVisibility } from "../gh";
import { evidenceComment } from "../notify";
import { e2eSuiteDir } from "../acceptance-state";
import { receipt } from "../receipts";
import { isMachineMode, type RepoConfig } from "../types";
import { resolveQuality, runStructureGate, type StructureGateResult } from "../structure";
import { isUiPath, resolveUiPolicy, runUiGate, uiRouteHints, type UiGateResult } from "../ui-policy";

export interface GateFailure {
  gate: string;
  detail: string;
  /** multi-line reproduction evidence for the repair round: the failing
   *  probe's command, expect, gate verdict, and the actual response body —
   *  the implementing agent must not have to guess at the failing input */
  repair?: string;
}

export interface VerifyProvenance {
  /** host/compose modes: the local worktree HEAD the gates probed */
  worktreeHead: string | null;
  /** the PR head every mode anchored on (machine mode verifies the pushed branch) */
  prHead: string | null;
  /** evidence sidecar path — unique per attempt, first failure survives retries */
  sidecar: string;
}

export interface VerifyOutcome {
  pass: boolean;
  failures: GateFailure[];
  scenarios: ScenarioResult[];
  /** the authored browser suite's gate result, when the repo turned it on
   *  and a suite exists (docs/acceptance.md) — a fail is a GateFailure too */
  e2e?: SuiteRunResult;
  /** the verify-time branch penthera scan — report-only PR evidence, never
   *  a gate and never a filer (the post-merge main scan files issues) */
  security?: SecurityScanResult;
  /** deterministic structure gate result (docs/code-quality.md) */
  structure?: StructureGateResult;
  /** deterministic UI contract gate result (docs/ui-quality.md) */
  ui?: UiGateResult;
  /** deterministic screenshot gate result (docs/ui-quality.md) */
  visual?: VisualGateResult;
  provenance?: VerifyProvenance;
}

export interface VisualGateResult {
  pass: boolean;
  summary: string;
  shots: EvidenceShot[];
  /** evidence run directory; each shot.path is relative to it (tour/…) */
  dir?: string;
  note?: string;
}

/**
 * Per-attempt evidence sidecar (archon-steal #6): which revision the gates
 * probed and exactly what they saw, in a path unique to this attempt so a
 * retry can never overwrite the first failure's bodies. Months later,
 * "which sha did the asterisk gate probe?" is answerable from disk.
 */
let evidenceSeq = 0;
export function writeVerifyEvidence(
  stateDir: string,
  slug: string,
  issue: number,
  data: {
    attempt?: number;
    pr: number | null;
    worktreeHead: string | null;
    prHead: string | null;
    failures: GateFailure[];
    scenarios: ScenarioResult[];
    e2e?: { pass: boolean; summary: string; evidence?: { run: string; dir: string; images: number } };
    security?: { pass: boolean; summary: string };
    structure?: { pass: boolean; summary: string; files: number };
    ui?: { pass: boolean; summary: string; files: number };
    visual?: { pass: boolean; summary: string; shots: number; dir?: string };
  }
): string {
  const dir = join(stateDir, "repos", slug, "issues", String(issue), "verify-evidence");
  mkdirSync(dir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const path = join(dir, `attempt-${data.attempt ?? "x"}-${ts}-${++evidenceSeq}.json`);
  writeFileSync(path, JSON.stringify({ recordedAt: new Date().toISOString(), issue, ...data }, null, 2) + "\n");
  return path;
}

function summarizeScenario(s: ScenarioResult): string {
  if (s.error) return `${s.name}: ${s.error}`;
  const failed = s.results.filter((r) => !r.pass).map((r) => `${r.id} (${r.detail})`);
  return failed.length === 0 ? `${s.name}: all ${s.results.length} probes green` : `${s.name}: ${failed.join("; ")}`;
}

/** The repair round's eyes: for every failed probe, what was sent, what the
 *  gate expected, and (capped) what the product actually answered. Evidence,
 *  not verdicts — the agent reproduces, it doesn't take our word. */
function repairForScenario(s: ScenarioResult): string {
  if (s.error) return `The ${s.name} scenario itself errored before probing: ${s.error}`;
  const lines: string[] = [];
  for (const r of s.results.filter((x) => !x.pass)) {
    lines.push(`✗ ${r.id} — ${r.description}`);
    if (r.command) lines.push(`  probe ran: ${r.command}`);
    lines.push(`  gate said: ${r.detail}`);
    if (r.body !== undefined) {
      lines.push("  response body the server actually returned:");
      lines.push(r.body.split("\n").map((l) => "    " + l).join("\n"));
    }
  }
  return lines.join("\n");
}

/**
 * All deterministic gates in one place. Nothing here trusts anything an
 * agent said: changed-paths come from git, CI state from GitHub, runtime
 * behavior from black-box scenario probes.
 */
export async function runVerify(
  cfg: RepoConfig,
  gh: GhApi,
  opts: {
    stateDir: string;
    issue: number;
    /** host/compose mode: the local worktree the change lives in */
    worktree?: string;
    /** any machine mode: scenario setup/start run inside this machine */
    machine?: { bash(script: string, opts?: { timeoutMs?: number }): Promise<import("../machine").ShRes> };
    pr: number | null;
    attempt?: number;
    /** lap id: names the evidence run dir (verify-<lap>-<attempt>-<stamp>) */
    lapId?: number;
    /** issue text (title/body) for UI classification + screenshot route hints */
    issueInfo?: { title?: string; body?: string };
  }
): Promise<VerifyOutcome> {
  const failures: GateFailure[] = [];
  const scenarios: ScenarioResult[] = [];
  let structure: StructureGateResult | undefined;
  let ui: UiGateResult | undefined;

  // provenance anchors, captured BEFORE probing: the merge refuses to run if
  // the PR head later differs from the prHead recorded here (TOCTOU guard)
  let worktreeHead: string | null = null;
  if (opts.worktree) {
    const r = await sh(["git", "-C", opts.worktree, "rev-parse", "HEAD"], { timeoutMs: 15000 });
    worktreeHead = r.code === 0 ? r.stdout.trim() || null : null;
  }
  let prHead: string | null = null;
  if (opts.pr !== null) {
    try { prHead = await gh.prHeadSha(opts.pr); } catch { prHead = null; }
  }

  // 1. changed gate (re-checked here so repairs are judged the same way).
  // Machine mode judges the fetched pushed branch — same diff, another side
  // of the tunnel.
  const paths = opts.machine
    ? await withSourceLock(cfg.slug, () => changedPathsFromRef(sourceDir(opts.stateDir, cfg.slug), cfg.default_branch, branchName(opts.issue)))
    : await changedPaths(opts.worktree!, cfg.default_branch);
  if (paths.length === 0) {
    failures.push({
      gate: "changed",
      detail: "no changed paths vs base — nothing was implemented",
      repair: "The previous attempt produced no commits ahead of the base branch. Implement the issue per the plan and git-commit every change before finishing — an uncommitted worktree is indistinguishable from no work.",
    });
  } else if (lockfileOnly(paths)) {
    failures.push({
      gate: "changed",
      detail: `only lockfiles changed (${paths.join(", ")}) — no substantive work`,
      repair: `Only lockfiles changed (${paths.join(", ")}). The commit gate needs substantive changes on top of the base branch.`,
    });
  }

  // 1b. secret-leak gate: a committed credential must never reach the PR or
  // main. The diff is exactly what the PR would add/remove; names only in the
  // failure text (the value must not be copied into a receipt).
  const secretValues = readDeclaredRepoSecrets(opts.stateDir, cfg);
  if (Object.keys(secretValues).length > 0) {
    try {
      const diff = opts.machine
        ? await withSourceLock(cfg.slug, () =>
            changedTextFromRef(sourceDir(opts.stateDir, cfg.slug), cfg.default_branch, branchName(opts.issue))
          )
        : await changedText(opts.worktree!, cfg.default_branch);
      const leaked = findSecretValuesInAddedLines(diff, secretValues);
      if (leaked.length > 0)
        failures.push({
          gate: "secret-leak",
          detail: `the committed change contains ${leaked.join(", ")} — rotate the credential(s) before merging`,
          repair: `The branch diff contains the value of ${leaked.join(", ")}. Remove it from every commit (rebase), rotate the credential, and re-run the product with the new value. Never print or commit a secret.`,
        });
    } catch (e: any) {
      failures.push({
        gate: "secret-leak",
        detail: `could not read the branch diff for the secret scan: ${String(e?.message ?? e).slice(0, 200)}`,
      });
    }
  }

  // 1c. structure gate (docs/code-quality.md): the changed code files, judged
  // from git refs against the repo's line budgets with a ratchet. A new file
  // over the cap, a file crossing it, or growth of an already-over-cap file
  // fails; an existing giant may shrink or stay flat. This is the gate that
  // stops the "every lap appends to app.ts" failure mode; the prompts and the
  // software-engineering skill teach the shape, this proves it.
  if (paths.length > 0 && resolveQuality(cfg).enabled) {
    try {
      structure = opts.machine
        ? await withSourceLock(cfg.slug, () =>
            runStructureGate({
              cwd: sourceDir(opts.stateDir, cfg.slug),
              baseRef: `origin/${cfg.default_branch}`,
              headRef: `origin/${branchName(opts.issue)}`,
              cfg,
            })
          )
        : await runStructureGate({
            cwd: opts.worktree!,
            baseRef: `origin/${cfg.default_branch}`,
            headRef: "HEAD",
            cfg,
          });
      failures.push(...structure.failures);
    } catch (e: any) {
      // fail closed: a git read error must not let an unjudged diff merge
      failures.push({
        gate: "structure",
        detail: `could not evaluate the change's structure: ${String(e?.message ?? e).slice(0, 300)}`,
      });
    }
  }

  // 1d. UI contract gate (docs/ui-quality.md): any diff that touches frontend
  // files must use Tailwind + an approved library recorded in docs/UI_LIBRARY.md
  // (+ components.json for React/Next). Same git-ref truth as structure.
  const uiPolicy = resolveUiPolicy(cfg);
  const uiTouched = paths.some(isUiPath);
  if (paths.length > 0 && uiTouched && uiPolicy.enabled) {
    try {
      ui = opts.machine
        ? await withSourceLock(cfg.slug, () =>
            runUiGate({
              cwd: sourceDir(opts.stateDir, cfg.slug),
              headRef: `origin/${branchName(opts.issue)}`,
              paths,
              cfg,
            })
          )
        : await runUiGate({
            cwd: opts.worktree!,
            headRef: "HEAD",
            paths,
            cfg,
          });
      failures.push(...ui.failures);
    } catch (e: any) {
      // fail closed: a git read error must not let an unjudged UI diff merge
      failures.push({
        gate: "ui",
        detail: `could not evaluate the change's UI contract: ${String(e?.message ?? e).slice(0, 300)}`,
      });
    }
  }

  // 2. CI gate
  if (opts.pr !== null) {
    const ci = await waitChecks(gh, opts.pr, cfg.merge.required_checks, cfg.timeouts.checks_minutes * 60_000, {
      graceMs: cfg.merge.ci_grace_seconds * 1000,
    });
    if (!ci.pass) failures.push({ gate: "ci", detail: ci.detail });
  }

  // the e2e + visual gates ride the runtime scenario's window via afterProbes;
  // the holders harvest lane results across the loop below
  const e2eHolder: {
    result?: SuiteRunResult;
    infra?: string;
    evidenceMeta?: { run: string; dir: string; manifest: EvidenceManifest };
    evidence?: EvidenceBundle;
  } = {};
  const visualHolder: { result?: VisualGateResult; evidence?: EvidenceBundle } = {};
  const gateApplies = !!cfg.acceptance?.e2e && e2eSuiteExists(opts.stateDir, cfg.slug) && !!cfg.scenario.runtime;
  if (gateApplies) {
    // one-time notice for the 2026-12-11 default flip: a repo whose stored
    // config never chose e2e is now gated because the default changed
    try {
      const raw = JSON.parse(readFileSync(join(opts.stateDir, "repos", cfg.slug, "config.json"), "utf8"));
      if (raw?.acceptance?.e2e === undefined) {
        const marker = join(opts.stateDir, "repos", cfg.slug, "e2e-default-on.receipt");
        if (!existsSync(marker)) {
          writeFileSync(marker, `${new Date().toISOString()} e2e gate default-on\n`);
          receipt(
            opts.stateDir,
            `e2e gate is ON by default for ${cfg.slug} (an authored suite exists); patch {"acceptance":{"e2e":false}} to opt out`,
            cfg.slug
          );
        }
      }
    } catch {
      // a missing/unreadable config is not this check's problem
    }
  }
  const visualGateRequested = uiPolicy.visualGate && uiTouched;
  const visualGateApplies = visualGateRequested && !!cfg.scenario.runtime;
  if (visualGateRequested && !cfg.scenario.runtime) {
    failures.push({
      gate: "visual",
      detail: `UI change touches ${paths.filter(isUiPath).length} frontend file(s) but scenario.runtime is not configured, so the visual gate cannot boot the product or capture screenshots.`,
      repair:
        "Configure scenario.runtime (and its start/readiness) so verify can boot the product and screenshot the changed routes, or explicitly disable the visual gate with ui.visual_gate=false.",
    });
  }
  // one evidence run per verify attempt for either gate; screenshots land outside the repo
  const evidenceApplies = gateApplies || visualGateApplies;
  const evidenceRun = evidenceApplies ? newEvidenceRun("verify", { lap: opts.lapId ?? 0, attempt: opts.attempt ?? 1 }) : "";
  const evidenceRunDir = evidenceApplies ? evidenceDir(opts.stateDir, cfg.slug, evidenceRun) : "";
  // computed inside the runtime scenario loop, consumed by afterProbes
  let runtimeTourRoutes: ReturnType<typeof tourRoutesFor> = [];
  let runtimeTourSetup: string | undefined;
  const extraTourRoutes = (opts.issueInfo ? uiRouteHints(opts.issueInfo) : []).map((path) => ({
    name: path.replace(/^\/+/, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "page",
    path,
  }));
  if (gateApplies && opts.machine) {
    // the box needs the suite before the runtime window opens; a shipping
    // failure is INFRA (the infra rule, not the lap error path)
    try {
      await shipSuiteInBox(opts.machine, e2eSuiteDir(opts.stateDir, cfg.slug), BOX_SUITE_DIR);
    } catch (e) {
      e2eHolder.infra = `could not ship the suite into the box: ${e instanceof Error ? e.message.slice(0, 200) : e}`;
    }
  }
  const afterRuntimeProbes = async (ctx: {
    port: number;
    scratchDir?: string;
    env?: Record<string, string>;
    repoDir?: string;
    probesPassed: boolean;
  }): Promise<void> => {
    if (!ctx.probesPassed) {
      // the product is broken — the runtime/holdout findings lead the repair;
      // do not also blame a missing screenshot
      if (gateApplies) e2eHolder.infra = "skipped: the scenario probes already failed (fail-fast — a broken product wastes the browser)";
      if (visualGateApplies) {
        visualHolder.result = {
          pass: false,
          summary: "visual: skipped — scenario probes failed before screenshots",
          shots: [],
          dir: evidenceRunDir || undefined,
          note: "probes failed",
        };
      }
      return;
    }
    let suiteResult: SuiteRunResult | undefined;
    const notes: string[] = [];
    if (gateApplies) {
      if (e2eHolder.infra) {
        // ship failure: recorded as infra; still capture visual evidence if requested
      } else {
        try {
          suiteResult = await runSuiteInLane({
            lane: opts.machine ? "box" : "host",
            port: ctx.port,
            suiteDir: opts.machine ? BOX_SUITE_DIR : e2eSuiteDir(opts.stateDir, cfg.slug),
            timeoutMs: (cfg.acceptance?.e2e_minutes ?? 10) * 60_000,
            env: ctx.env,
            machineBash: opts.machine ? (script, o) => opts.machine!.bash(script, o) : undefined,
            secretsExports: opts.machine ? renderSecretExports(readDeclaredRepoSecrets(opts.stateDir, cfg), escapeSh) : undefined,
            evidence: evidenceRunDir ? { runDir: evidenceRunDir } : undefined,
          });
          e2eHolder.result = suiteResult;
          notes.push(...(suiteResult.evidenceNotes ?? []));
        } catch (e) {
          e2eHolder.infra = `transport error: ${e instanceof Error ? e.message.slice(0, 200) : e}`;
        }
      }
    }
    let shots: EvidenceShot[] = [];
    let tourNote: string | undefined;
    const shouldTour =
      evidenceRunDir &&
      (visualGateApplies || (!!suiteResult && suiteResult.pass && cfg.acceptance?.screens !== false));
    if (shouldTour) {
      try {
        const tour = await captureTour({
          routes: runtimeTourRoutes,
          baseUrl: `http://127.0.0.1:${ctx.port}`,
          outDir: join(evidenceRunDir, "tour"),
          lane: opts.machine ? "box" : "host",
          machineBash: opts.machine ? (script, o) => opts.machine!.bash(script, o) : undefined,
          env: opts.machine ? undefined : acceptanceSuiteEnv(cfg, opts.stateDir),
          setupEnv: readDeclaredRepoSecrets(opts.stateDir, cfg),
          setup: runtimeTourSetup,
          fullPage: cfg.acceptance?.screens_full_page !== false,
          // the visual gate always inspects desktop + 390×844 mobile
          mobile: visualGateApplies ? true : !!cfg.acceptance?.screens_mobile,
        });
        shots = tour.shots;
        tourNote = tour.note;
        if (tour.note) notes.push(tour.note);
      } catch (e) {
        tourNote = `tour failed: ${e instanceof Error ? e.message.slice(0, 200) : e}`;
        notes.push(tourNote);
      }
    }
    if (visualGateApplies) {
      const routes = [...new Set(shots.map((s) => s.route))];
      const viewports = [...new Set(shots.map((s) => s.viewport))];
      const hasDesktop = shots.some((s) => s.viewport === "desktop");
      const hasMobile = shots.some((s) => s.viewport === "mobile");
      const pass = shots.length > 0 && hasDesktop && hasMobile;
      visualHolder.result = {
        pass,
        summary: pass
          ? `visual: ${shots.length} screenshot(s) across ${routes.length} route(s) (${viewports.join(" + ")})`
          : `visual: screenshot gate failed — captured ${shots.length} shot(s)${hasDesktop ? "" : " (no desktop)"}${hasMobile ? "" : " (no mobile)"}${tourNote ? ` — ${tourNote}` : ""}`,
        shots,
        dir: evidenceRunDir || undefined,
        note: tourNote,
      };
      if (!pass) {
        failures.push({
          gate: "visual",
          detail: visualHolder.result.summary,
          repair: tourNote?.includes("tour setup failed")
            ? `The factory-state screens.json setup script failed: ${tourNote}. That file is operator-owned state (state/repos/${cfg.slug}/screens.json) outside the repo — fix its setup or remove the \`setup\` key, or set \`ui.visual_gate=false\` if this repo genuinely cannot be screenshotted.`
            : `The visual gate requires real desktop (1280×720) and mobile (390×844) screenshots of the changed UI. ${tourNote ? `Capture failed: ${tourNote}. ` : ""}` +
              "Ensure the app boots, the changed routes render, and agent-browser is available in this lane (host/compose: `foreman host-tools`; machine: re-bake the snapshot). If this repo genuinely cannot be screenshotted, set `ui.visual_gate=false` explicitly with a reason.",
        });
      }
    }
    if (evidenceRunDir) {
      try {
        const manifest: EvidenceManifest = {
          schema: 1,
          slug: cfg.slug,
          run: evidenceRun,
          kind: "verify",
          issue: opts.issue,
          attempt: opts.attempt,
          head: prHead ?? worktreeHead ?? undefined,
          at: new Date().toISOString(),
          suite: suiteResult?.report ?? null,
          artifacts: suiteResult?.evidenceArtifacts ?? [],
          tour: shots,
          notes,
        };
        finalizeEvidence(evidenceRunDir, manifest);
        for (const pruned of pruneEvidence(opts.stateDir, cfg.slug)) receipt(opts.stateDir, `evidence pruned: ${pruned}`, cfg.slug);
        // publishing waits until the scenario window closes (below): a slow
        // bucket must never hold the product up
        e2eHolder.evidenceMeta = { run: evidenceRun, dir: evidenceRunDir, manifest };
        for (const n of notes.slice(0, 4)) receipt(opts.stateDir, `evidence note: ${n}`, cfg.slug);
      } catch (e) {
        receipt(opts.stateDir, `evidence write failed (lap unaffected): ${e instanceof Error ? e.message.slice(0, 200) : e}`, cfg.slug);
      }
    }
  };

  // 3. runtime + holdout scenarios (outside the repo by contract). Container
  // mode: setup/start/teardown run in the product's worker container (PORT
  // forwarded explicitly — docker does not inherit the client's env), probes
  // stay host-side and black-box against the published ports.
  for (const [key, file] of [
    ["runtime", cfg.scenario.runtime],
    ["holdout", cfg.scenario.holdout],
  ] as const) {
    if (!file) continue;
    const path = join(opts.stateDir, "repos", cfg.slug, file);
    let spec;
    try {
      spec = loadScenario(path);
      spec.port = resolveScenarioPort(spec, cfg.scenario.ports);
      if (key === "runtime" && (gateApplies || visualGateApplies)) {
        runtimeTourRoutes = tourRoutesFor(cfg, opts.stateDir, spec, extraTourRoutes);
        runtimeTourSetup = loadScreensConfig(opts.stateDir, cfg.slug).setup;
      }
    } catch (e: any) {
      failures.push({ gate: key, detail: `bad scenario file ${path}: ${e.message}` });
      continue;
    }
    const scratch = join(issueDir(opts.stateDir, cfg.slug, opts.issue), key === "runtime" ? "verify" : "holdout");
    mkdirSync(join(scratch, ".."), { recursive: true });
    let result: ScenarioResult;
    if (opts.machine && isMachineMode(cfg.env.mode)) {
      // setup + start run inside the machine; every probe judges the box's OWN
      // loopback over the machine's exec/bash primitive (instabox: ssh gateway
      // channel; boxd: hardened exec wrapper). $WORKTREE is the machine's copy
      // of the product — the same contract compose mode forwards over.
      // preClean's container analogue is the runner's own pidfile kill: a
      // previous run's server group dies before the next start.
      result = await runScenarioInMachine(spec, {
        bash: (script, timeoutMs) => opts.machine!.bash(script, { timeoutMs: timeoutMs ?? 600000 }),
        repoDir: repoDirFor(cfg),
      }, {
        readinessSeconds: cfg.timeouts.readiness_seconds,
        defaultProbeMs: cfg.timeouts.probe_ms,
        key: `${cfg.slug}-${opts.issue}-${key}`,
        reservedPorts: cfg.scenario.ports,
        // the product's own keys, exported into every in-box scenario command
        secrets: readDeclaredRepoSecrets(opts.stateDir, cfg),
        afterProbes: key === "runtime" && (gateApplies || visualGateApplies) ? (ctx) => afterRuntimeProbes(ctx) : undefined,
      });
    } else {
      const envBuild =
        cfg.env.mode === "compose"
          ? buildStageCmd(cfg, opts.worktree!, opts.stateDir, `pdf-${cfg.slug}-${opts.issue}-${key}`, {
              extraEnv: { PORT: String(spec.port), WORKTREE: opts.worktree! },
              publishPorts: true, // scenario runs are the ONLY publishers of the port pair
            })
          : undefined;
      result = await runScenario(spec, scratch, {
        readinessSeconds: cfg.timeouts.readiness_seconds,
        defaultProbeMs: cfg.timeouts.probe_ms,
        worktree: opts.worktree,
        preClean: `pdf-${cfg.slug}-`,
        passEnv: cfg.env.pass_env,
        secrets: readDeclaredRepoSecrets(opts.stateDir, cfg),
        wrap: envBuild
          ? { argvPrefix: envBuild.argvPrefix, cleanup: () => sh(envBuild.cleanup!, { timeoutMs: 20000 }) }
          : undefined,
        afterProbes: key === "runtime" && (gateApplies || visualGateApplies) ? (ctx) => afterRuntimeProbes(ctx) : undefined,
      });
    }
    scenarios.push(result);
    if (!result.pass) {
      failures.push({ gate: key, detail: summarizeScenario(result), repair: repairForScenario(result) });
    }
  }

  if (visualGateApplies && !visualHolder.result) {
    failures.push({
      gate: "visual",
      detail: "visual gate did not run: the runtime scenario never reached the screenshot step.",
      repair:
        "Ensure the runtime scenario boots the product to readiness so verify can capture the desktop + mobile screenshots, or explicitly disable the visual gate with ui.visual_gate=false.",
    });
  }

  // the product window is closed — publish the evidence now, bounded so a slow
  // bucket cannot stretch the lap. The comment is posted later anyway.
  if (e2eHolder.evidenceMeta) {
    const meta = e2eHolder.evidenceMeta;
    try {
      const published = await publishEvidence(meta.dir, meta.manifest, { deadlineMs: 60_000 });
      e2eHolder.evidence = {
        run: meta.run,
        dir: meta.dir,
        manifest: meta.manifest,
        urls: published.urls,
        publishNote: published.note,
      };
      if (published.note) receipt(opts.stateDir, `evidence publish: ${published.note}`, cfg.slug);
    } catch (e) {
      e2eHolder.evidence = {
        run: meta.run,
        dir: meta.dir,
        manifest: meta.manifest,
        urls: {},
        publishNote: `publishing failed: ${e instanceof Error ? e.message.slice(0, 200) : e}`,
      };
      receipt(opts.stateDir, `evidence publish failed (lap unaffected): ${e instanceof Error ? e.message.slice(0, 200) : e}`, cfg.slug);
    }
    if (visualHolder.result) visualHolder.evidence = e2eHolder.evidence;
  }

  // 4. the e2e verdict, harvested from the runtime window's afterProbes seam
  // (docs/acceptance.md): the suite ran in the SAME product-up window as the
  // probes — the product starts once per lap, no separate box per merge. A
  // suite that RAN and failed is a GATE failure (repair loop, the failing
  // tests are the findings); a suite that could NOT run (transport throw, no
  // report, failed-probe skip) is INFRA — receipted loudly, never a gate
  // failure, never an attempt burn. The gate skips while no suite exists
  // (the drain-time walk authors one) or the flag is off.
  let e2e: SuiteRunResult | undefined;
  if (e2eHolder.infra) {
    receipt(opts.stateDir, `e2e gate skipped (infra, not a product failure — the next lap retries): ${e2eHolder.infra}`, cfg.slug);
  } else if (e2eHolder.result) {
    e2e = e2eHolder.result;
    if (e2eHolder.evidence) e2e.evidence = e2eHolder.evidence;
    // a product failure is one the implementer can ACT on: the report lists
    // actual test failures. Everything else — no report, a passed report
    // with a nonzero runner rc (it died after the tests), a non-passed
    // status with an empty failure list (interrupted mid-run) — carries no
    // actionable evidence, so it is infra: receipted, retried next lap.
    const productFailure = !!e2e.report && e2e.report.failures.length > 0;
    if (!e2e.pass && productFailure) {
      failures.push({ gate: "e2e", detail: e2e.summary, repair: repairForE2e(e2e.report) });
    } else if (!e2e.pass) {
      const result = e2eHolder.result;
      e2e = undefined;
      // Carry the runner's own diagnosis (exit code + log tail) into the
      // receipt: the bare phrase hid a CONFIG_LOAD_FAILED (the removed
      // defineConfig import, e2e 0.5+) on every prymal lap for days.
      const why = !result.report
        ? result.summary
        : result.report.status === "passed"
          ? `the suite passed but the runner exited nonzero (${result.summary})`
          : `the run ended without test failures (status ${result.report.status})${result.logTail ? ` — runner log: ${result.logTail.slice(0, 300)}` : ""}`;
      receipt(opts.stateDir, `e2e gate skipped (infra): ${why} — the next lap retries`, cfg.slug);
    }
  }

  // 5. the branch penthera scan — report-only PR evidence (docs/acceptance.md):
  // static and host-side, so it costs minutes of CPU and zero tokens. It NEVER
  // fails the lap and NEVER files: inherited findings are the post-merge scan
  // on merged main's job; this one only feeds the evidence comment. Skipped
  // when another gate already failed — the lap is heading to repair anyway
  // and the scan would just spend its minutes for an unread comment.
  let security: SecurityScanResult | undefined;
  if (cfg.acceptance?.security && opts.pr !== null && failures.length === 0) {
    if (process.env.PDF_SECURITY_SCAN_OFF === "1") {
      // test seam: the wiring runs, the scanner doesn't
      security = { pass: true, summary: "scan disabled (PDF_SECURITY_SCAN_OFF)", filed: [] };
    } else {
      const branch = branchName(opts.issue);
      try {
        security = await runSecurityScan(cfg, gh, { stateDir: opts.stateDir, ref: `origin/${branch}`, reportOnly: true });
        receipt(opts.stateDir, `security scan on ${branch}: ${security.summary}`, cfg.slug);
      } catch (e) {
        security = { pass: false, summary: "scan errored", note: String(e instanceof Error ? e.message : e).slice(0, 200), filed: [] };
        receipt(opts.stateDir, `security scan on ${branch} errored (report-only, lap unaffected): ${security.note}`, cfg.slug);
      }
    }
  }

  const sidecar = writeVerifyEvidence(opts.stateDir, cfg.slug, opts.issue, {
    attempt: opts.attempt,
    pr: opts.pr,
    worktreeHead,
    prHead,
    failures,
    scenarios,
    e2e: e2e
      ? {
          pass: e2e.pass,
          summary: e2e.summary,
          evidence: e2e.evidence
            ? { run: e2e.evidence.run, dir: e2e.evidence.dir, images: Object.keys(e2e.evidence.urls).length }
            : undefined,
        }
      : undefined,
    security: security ? { pass: security.pass, summary: security.summary } : undefined,
    structure: structure ? { pass: structure.pass, summary: structure.summary, files: structure.stats.length } : undefined,
    ui: ui ? { pass: ui.pass, summary: ui.summary, files: ui.files.length } : undefined,
    visual: visualHolder.result
      ? {
          pass: visualHolder.result.pass,
          summary: visualHolder.result.summary,
          shots: visualHolder.result.shots.length,
          dir: visualHolder.result.dir,
        }
      : undefined,
  });

  // the PR evidence comment (report-only, docs/acceptance.md): the e2e +
  // branch-scan verdicts where a human reviewer reads them. Finding details
  // follow the same disclosure rule as issue filing (public repos get
  // counts, never file/line/sink). The factory UPDATES its own previous
  // evidence comment in place — one comment per PR, not one per attempt
  // (PR #16 review, M5). A failure here is a receipt — it never routes the
  // lap into the error path.
  if (opts.pr !== null && (e2e || security || visualHolder.result)) {
    try {
      const visibility = await repoVisibility(cfg.repo).catch(() => null);
      const viewer = await gh.viewerLogin().catch(() => null);
      const body = evidenceComment({
        attempt: opts.attempt,
        floor: cfg.acceptance?.severity_floor ?? "medium",
        mayDetailSecurity: mayFileSecurityFindings(visibility, cfg),
        e2e: e2e ? { pass: e2e.pass, summary: e2e.summary, failures: e2e.report?.failures, evidence: e2e.evidence } : null,
        visual: visualHolder.result
          ? { pass: visualHolder.result.pass, summary: visualHolder.result.summary, evidence: visualHolder.evidence }
          : null,
        security: security ? { pass: security.pass, summary: security.summary, note: security.note, kind: security.kind } : null,
      });
      // only OUR comment is updated — a same-marker comment by someone else
      // must not be PATCHed by the factory (PR #16 round 2, suggestion 3)
      const mine = (await gh.issueComments(opts.pr)).filter((c) => c.login === viewer && c.body.startsWith("## Acceptance evidence"));
      if (mine.length > 0) await gh.issueCommentUpdate(mine[mine.length - 1].id, body);
      else await gh.issueComment(opts.pr, body);
      receipt(opts.stateDir, `acceptance evidence posted on PR#${opts.pr}`, cfg.slug);
    } catch (e) {
      receipt(opts.stateDir, `acceptance evidence comment failed (lap unaffected): ${String(e instanceof Error ? e.message : e).slice(0, 200)}`, cfg.slug);
    }
  }
  return { pass: failures.length === 0, failures, scenarios, e2e, security, structure, ui, visual: visualHolder.result, provenance: { worktreeHead, prHead, sidecar } };
}

/** The e2e gate's repair evidence: the failing tests with their recorded
 *  errors — the implementing agent reproduces from these, not from a
 *  one-line verdict. (The full report.json stays in factory state.) */
function repairForE2e(report: E2eSummary | null): string | undefined {
  if (!report || report.failures.length === 0) return undefined;
  return report.failures
    .slice(0, 10)
    .map((f) => `✗ ${f.file} :: ${f.testId} (${f.status})${f.error ? `: ${f.error}` : ""}`)
    .join("\n");
}

export function scenarioSummary(scenarios: ScenarioResult[]): string {
  return scenarios.length === 0 ? "(no scenarios configured)" : scenarios.map(summarizeScenario).join("\n");
}

/**
 * Post-merge regression pass (archon-steal #1, report-only form): re-run the
 * repo's scenario contracts against the ACTUAL merged main. A chained lap
 * verifies its branch pre-merge, but main's post-squash tree is one no gate
 * has probed whenever a human push landed between laps — this is the
 * standing "main is contract-green" receipt. Report-only by design: it
 * repairs nothing and pauses nothing; a failure files one deduped evidence
 * issue and the chain moves on. Blocking semantics come later, once the
 * pass has proven quiet. Host/compose repos only — machine-mode repos get
 * their per-lap verify against current main already.
 */
export async function runPostMergeRegression(
  cfg: RepoConfig,
  gh: GhApi,
  opts: { stateDir: string; pr: number }
): Promise<{ pass: boolean; summary: string; issue: number | null }> {
  const src = sourceDir(opts.stateDir, cfg.slug);
  const tmpRoot = join(opts.stateDir, "repos", cfg.slug, "issues", "regression");
  rmSync(tmpRoot, { recursive: true, force: true });
  mkdirSync(tmpRoot, { recursive: true });
  const wt = join(tmpRoot, "wt");
  const fetched = await sh(["git", "-C", src, "fetch", "origin", cfg.default_branch, "--prune"], { timeoutMs: 120_000 });
  if (fetched.code !== 0) return { pass: false, summary: `fetch failed: ${fetched.stderr.trim().slice(0, 200)}`, issue: null };
  const added = await sh(["git", "-C", src, "worktree", "add", "--detach", wt, `origin/${cfg.default_branch}`], { timeoutMs: 120_000 });
  if (added.code !== 0) return { pass: false, summary: `worktree add failed: ${added.stderr.trim().slice(0, 200)}`, issue: null };
  try {
    const scenarios: ScenarioResult[] = [];
    for (const [key, file] of [
      ["runtime", cfg.scenario.runtime],
      ["holdout", cfg.scenario.holdout],
    ] as const) {
      if (!file) continue;
      const path = join(opts.stateDir, "repos", cfg.slug, file);
      let spec;
      try {
        spec = loadScenario(path);
        spec.port = resolveScenarioPort(spec, cfg.scenario.ports);
      } catch (e: any) {
        scenarios.push({ name: key, pass: false, error: `bad scenario file ${path}: ${e.message}`, results: [] });
        continue;
      }
      const scratch = join(tmpRoot, key);
      const envBuild =
        cfg.env.mode === "compose"
          ? buildStageCmd(cfg, wt, opts.stateDir, `pdf-${cfg.slug}-regress-${key}`, {
              extraEnv: { PORT: String(spec.port), WORKTREE: wt },
              publishPorts: true,
            })
          : undefined;
      const result = await runScenario(spec, scratch, {
        readinessSeconds: cfg.timeouts.readiness_seconds,
        defaultProbeMs: cfg.timeouts.probe_ms,
        worktree: wt,
        preClean: `pdf-${cfg.slug}-`,
        passEnv: cfg.env.pass_env,
        secrets: readDeclaredRepoSecrets(opts.stateDir, cfg),
        wrap: envBuild
          ? { argvPrefix: envBuild.argvPrefix, cleanup: () => sh(envBuild.cleanup!, { timeoutMs: 20000 }) }
          : undefined,
      });
      scenarios.push(result);
    }
    const failed = scenarios.filter((s) => !s.pass);
    const summary = scenarios.length === 0 ? "no scenarios configured" : scenarios.map(summarizeScenario).join("\n");
    if (failed.length === 0) return { pass: true, summary, issue: null };

    const failingNames = failed.map((s) => s.name).join("+");
    const title = `[regression] ${cfg.default_branch} broke the ${failingNames} contract after PR #${opts.pr}`;
    const body = [
      `Post-merge regression pass against \`origin/${cfg.default_branch}\` (report-only: the chain was not paused).`,
      `Merged via PR #${opts.pr}; the scenarios had passed on the branch before the squash.`,
      "",
      ...failed.map((s) => repairForScenario(s)),
      "",
      "This issue is evidence, not a repair order — the next lap or a human decides.",
    ].join("\n");
    let issue: number | null = null;
    let notFiled = "";
    try {
      const open = await gh.issueList("open", 100);
      if (!open.some((i) => i.title === title)) issue = await gh.issueCreate(title, body);
    } catch (e) {
      // still never fatal to the chain, but no longer silent: a bare catch
      // here hid a call to issueListOpen — a method GhApi never had — so not
      // one regression issue was ever filed
      notFiled = `\n(regression issue NOT filed: ${e instanceof Error ? e.message : String(e)})`;
    }
    return { pass: false, summary: summary + notFiled, issue };
  } finally {
    await sh(["git", "-C", src, "worktree", "remove", "--force", wt], { timeoutMs: 30_000 });
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}
