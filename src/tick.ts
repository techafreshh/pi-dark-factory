import { dirname, join, resolve } from "node:path";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { MAX_BOX_IMAGE_BYTES, readRegularFile } from "./evidence";
import { loadRepoConfig, resolveModels } from "./config";
import { buildStageCmd } from "./env";
import { sh } from "./sh";
import { Gh, type GhApi } from "./gh";
import { branchName, issueDir, sessionDir as sessionDirOf, sourceDir, sourceDir as sourceDirOf, worktreeDir, addWorktree, changedPaths, changedPathsFromRef, commitsAhead, commitsAheadRef, ensureSource, fetchBranch, lockfileOnly, pushBranch, removeWorktree, supersedeIssueFiles, uncommitted, withSourceLock } from "./gitws";
import { machineNameFor } from "./instabox";
import { buildMachineEnvFile, InfraUnavailableError, isInfraTransportText, openLapMachine, rebaseScriptFor, repoDirFor, resetToBaseScriptFor, escapeSh, type LapMachineLike } from "./machine";
import { openBoxdLapMachine } from "./machine-boxd";
import { openDaytonaLapMachine } from "./machine-daytona";
import { openE2bLapMachine } from "./machine-e2b";
import { openInstavmLapMachine } from "./machine-instavm";
import { openDockerCloudLapMachine } from "./machine-docker-cloud";
import { acquireSlot, bindLease, configForPool, lanePools, releaseSlot, type SlotLease } from "./allocator";
import { maybeDrainAcceptance, runPostMergeExtras } from "./postmerge";
import { runParallel, type MergeQueue } from "./parallel";
import { Ledger } from "./ledger";
import { blockedComment, mergedComment, needsContextComment, noActionComment, stuckSummaryComment } from "./notify";
import { BillingHoldError, billingHold, callPiWithFallback, type PiStageResult } from "./pi";
import { receipt, repoReceipt } from "./receipts";
import { scenarioSummary, runVerify, runPostMergeRegression, type VerifyOutcome } from "./stages/verify";
import type { MergeQueueState } from "./ledger";
import { DISCOVERY_LABEL, describeIntakeSkips, listClaimable, listClaimableDetailed, NEEDS_INFO_LABEL, prioritizeDiscoveries } from "./stages/intake";
import { buildPlanPrompt, parsePlan, PLANNER_SYSTEM } from "./stages/plan";
import { buildImplementPrompt, IMPLEMENTER_SYSTEM } from "./stages/implement";
import { buildReviewPrompt, parseDiscoveries, parseVerdict, parseVisualVerdict, REVIEWER_SYSTEM } from "./stages/review";
import { fileDiscoveries } from "./ops";
import { buildRuntimeContext, dockerCloudRuntimeFacts } from "./runtime-context";
import { readAgentsDocFrom } from "./agents-doc";
import { ensureHostExtension, extensionPresent, stageTools, webToggle } from "./webtools";
import { syncHostSkills } from "./skills";
import { missingSecrets, readAgentSecrets, readDeclaredRepoSecrets, scanSessionDirForSecrets } from "./secrets";
import { reapOrphanMachines } from "./ops";
import { acquireRepoLock, acquireTickLock, releaseRepoLock, releaseTickLock } from "./lock";
import { isMachineMode, type IssueLite, type ModelSpec, type RepoConfig, type StageModels, type StageName } from "./types";
import { isUiIssue } from "./ui-policy";

/** The per-mode lap-machine factory, shared by the lap loop and the
 *  acceptance hooks (the acceptance family boots it at issue 0). Tests
 *  inject their own through TickDeps.openMachine. */
/** Read the repo's AGENTS.md operating manual for a stage brief. Host/compose
 *  stages read the checkout they are about to work in (worktree for implement
 *  /review, source for plan); machine modes read the host source checkout
 *  because the in-box clone path does not exist on this machine. */
export function agentsDocForLap(
  cfg: RepoConfig,
  cwd: string,
  stateDir: string,
  onError?: (path: string, error: unknown) => void
): string | null {
  const dirs = isMachineMode(cfg.env.mode)
    ? [sourceDir(stateDir, cfg.slug)]
    : [cwd, sourceDir(stateDir, cfg.slug)];
  return readAgentsDocFrom(dirs, onError)?.content ?? null;
}

export function openLapMachineFor(cfg: RepoConfig, issue: number, log: (m: string) => void, lapId: number, stateDir: string): LapMachineLike {
  switch (cfg.env.mode) {
    case "boxd":
      return openBoxdLapMachine(cfg, issue, log, lapId, stateDir);
    case "daytona":
      return openDaytonaLapMachine(cfg, issue, log, lapId, stateDir);
    case "e2b":
      return openE2bLapMachine(cfg, issue, log, lapId, stateDir);
    case "instavm":
      return openInstavmLapMachine(cfg, issue, log, lapId, stateDir);
    case "docker-cloud":
      return openDockerCloudLapMachine(cfg, issue, log, lapId, stateDir);
    default:
      return openLapMachine(cfg, issue, log, lapId, stateDir);
  }
}

/**
 * A screenshot-upload failure is an infra error only when it is a platform
 * transport failure; a local evidence validation error (missing/oversized
 * PNG) is the lap's own and may burn an attempt.
 */
export function visualEvidenceInfraError(e: unknown): InfraUnavailableError | null {
  if (e instanceof InfraUnavailableError) return e;
  const msg = String(e instanceof Error ? e.message : e);
  return isInfraTransportText(msg)
    ? new InfraUnavailableError(`review evidence transport failed: ${msg.slice(0, 300)}`, "ssh")
    : null;
}

/**
 * Machine review runs inside the lap box, which cannot read host evidence
 * paths. Ship each PNG into a known in-box directory and return a visual
 * object whose paths point there. Per-file uploads keep every exec payload
 * small; a missing/oversized/failed shot is an infra error (the reviewer
 * cannot inspect what it was told to inspect), never a silent host path.
 */
export async function shipVisualEvidence(
  machine: LapMachineLike,
  visual: NonNullable<VerifyOutcome["visual"]>,
  issue: number
): Promise<NonNullable<VerifyOutcome["visual"]>> {  const shots = visual.shots ?? [];
  if (!visual.dir || shots.length === 0) return visual;
  const hostDir = resolve(visual.dir);
  const boxDir = `/tmp/pdf-review-evidence/${issue}`;
  const prep = await machine.bash(`rm -rf ${escapeSh(boxDir)} && mkdir -p ${escapeSh(boxDir)}`, { timeoutMs: 30_000 });
  if (prep.code !== 0)
    throw new Error(`could not prepare the review evidence dir in the box: ${(prep.stderr.trim() || prep.stdout.trim()).slice(0, 200)}`);
  const shipped: typeof shots = [];
  for (const shot of shots) {
    const rel = shot.path.replace(/^\.\//, "");
    if (!rel || rel.startsWith("/") || rel.split("/").includes("..")) continue;
    const hostPath = join(hostDir, rel);
    // evidence files are factory-generated, but the regular-file/symlink-safe
    // reader is the same hardened boundary the e2e screenshots use
    const bytes = readRegularFile(hostPath, MAX_BOX_IMAGE_BYTES);
    if (!bytes) continue;
    if (bytes.length === 0)
      throw new Error(`screenshot ${rel} is empty — cannot ship it into the review machine`);
    const dest = join(boxDir, rel);
    const script = `mkdir -p ${escapeSh(dirname(dest))} && printf %s ${escapeSh(Buffer.from(bytes).toString("base64"))} | base64 -d > ${escapeSh(dest)}`;
    const res = await machine.bash(script, { timeoutMs: 60_000 });
    if (res.code !== 0)
      throw new Error(`screenshot upload failed for ${rel}: ${(res.stderr.trim() || res.stdout.trim()).slice(0, 200)}`);
    shipped.push({ ...shot, path: rel });
  }
  if (shipped.length !== shots.length)
    throw new Error(`could not ship every screenshot into the review machine (${shipped.length}/${shots.length})`);
  return { ...visual, dir: boxDir, shots: shipped };
}

export interface CallStageArgs {
  models: StageModels;
  prompt: string;
  systemPrompt: string;
  cwd: string;
  tools: string[];
  sessionDir: string;
  /** unique docker --name / receipt key for this stage invocation */
  name: string;
  /** "where am I" brief — written to the cwd and prepended to the prompt */
  runtimeContext?: string;
  /** override the stage-budget wall clock (the acceptance walk's
   *  prd_minutes instead of timeouts.acceptance_minutes) */
  timeoutMs?: number;
}

export type CallStageFn = (
  stage: StageName,
  args: CallStageArgs
) => Promise<PiStageResult>;

/** per-stage wall-clock minutes; a hung stream is killed, never waited on forever */
const stageMinutes = (cfg: RepoConfig, stage: StageName): number =>
  (cfg.timeouts as any)[`${stage}_minutes`] ?? cfg.timeouts.stage_minutes;

/**
 * Quiet-kill: a live run never goes silent for long — thinking streams as
 * reasoning deltas and tool calls emit partial output — so N minutes of zero
 * stdout/stderr bytes means a hung tool process (e.g. a test run that never
 * exits), a wedged turn, or a stalled provider request. Kill it early so the
 * outcome reads "timeout" and the continue-ladder resumes the session at
 * once, instead of freezing until the full stage budget expires. The window
 * must exceed the slowest legitimate silent stretch (a quiet build/install
 * mid-tool), hence 15 minutes.
 */
const QUIET_KILL_MS = 15 * 60_000;

export function makeCallStage(cfg: RepoConfig, stateDir: string): CallStageFn {
  return async (stage, a) => {
    // every host-side stage gets the factory skills tree synced into
    // ~/.pi/agent/skills first. Only host- and compose-mode repos reach this
    // path: machine modes run plan, implement and review in the lap's box and
    // take the machine channel instead (PDF_PI_SKILLS_B64)
    syncHostSkills();
    // product secrets are scoped to the stages the repo allows (default
    // implement + acceptance); plan/review get none, and only DECLARED names
    // are ever injected
    const stageSecrets = readAgentSecrets(stateDir, cfg, stage);
    // container mode: pi runs inside the product's worker environment
    const envBuild = buildStageCmd(cfg, a.cwd, stateDir, a.name, { secrets: stageSecrets });
    const base = {
      binary: cfg.pi.binary,
      cwd: a.cwd,
      tools: a.tools,
      sessionDir: a.sessionDir,
      systemPrompt: a.systemPrompt,
      extraArgs: cfg.pi.extra_args,
      timeoutMs: a.timeoutMs ?? stageMinutes(cfg, stage) * 60_000,
      quietMs: QUIET_KILL_MS,
      passEnv: cfg.env.pass_env,
      // the repo's own product credentials, already stage-scoped and filtered
      // to declared names — read per spawn, never from the service env
      secrets: stageSecrets,
    };
    // "where am I" brief: prepended to the prompt (zero tool calls to see
    // it) and — where the working tree is local — written to disk beside it.
    // Machine-mode stages run in the box and get it prompt-only; the box
    // clone holds no host-side file.
    if (a.runtimeContext) {
      if (!isMachineMode(cfg.env?.mode)) {
        try {
          writeFileSync(a.cwd + "/.factory-context.md", a.runtimeContext + "\n");
        } catch {}
      }
    }
    const withContext = a.runtimeContext ? a.runtimeContext + "\n\n---\n\n" + a.prompt : a.prompt;
    const runnerPrefix = envBuild.containerized
      ? { argvPrefix: envBuild.argvPrefix, cleanupArgv: envBuild.cleanup }
      : undefined;
    if (runnerPrefix) {
      // container mode: sweep this repo's leaked stage containers before
      // spawning — a container from a killed lap holds the published
      // scenario ports and would fail every spawn with "port is already
      // allocated"
      const sweep = await sh(
        ["bash", "-c",
         // root-owned files from container stages (sessions, trust state)
         // would starve the factory user's own pi — repair ownership via a
         // root container through the docker socket (factory has no host sudo)
         `docker run --rm -v /home/factory/.pi:/fix alpine chown -R 1001:1001 /fix 2>/dev/null || true; ` +
         `docker ps -aq --filter name=pdf-${cfg.slug}- | xargs -r docker rm -f` +
         // a container publishing this repo's reserved scenario ports (any
         // name: a leaked compose stack, a foreign project) blocks every
         // spawned stage with "port is already allocated" — remove holders
         // name-agnostically; the ports are reserved to this repo by config
         (cfg.scenario.ports ?? []).map((p) => `; docker ps -aq --filter publish=${p} | xargs -r docker rm -f`).join("") +
         // self-heal the pi launcher's node seed: /usr/local/bin/pi (mounted
         // from .pi/agent/bin/pi) execs .pi/host-runtimes/node/bin/node —
         // when that binary goes missing (vanished twice on 2026-10-23, actor
         // unknown) every container spawn dies with exit 127. Re-copy it from
         // the factory user's node before the stage needs it, and RECEIPT the
         // repair so the disappearance window is time-stamped in laps.log.
         `; SEED=/home/factory/.pi/host-runtimes/node/bin/node; ` +
         `if [ ! -x $SEED ] && SRC=$(bash -lc 'command -v node' 2>/dev/null) && [ -x $SRC ]; ` +
         `then mkdir -p $(dirname $SEED) && cp $SRC $SEED && echo seed-repaired; fi`],
        { timeoutMs: 30000 }
      ).catch(() => null);
      if (sweep?.stdout?.includes("seed-repaired")) {
        repoReceipt(cfg.slug, stateDir, `seed-repaired: .pi/host-runtimes/node/bin/node was missing and re-copied — container spawns would have exited 127 (no /root/.pi mount change; a copy-erasing actor is at work — monitor laps.log for this line's timestamps)`);
      }
    }
    let res = await callPiWithFallback(
      { ...base, prompt: withContext, runnerPrefix },
      a.models
    );
    // Stream-death continue: when the model stream is cut or the stage burns
    // its clock, the completed turns already live in the session file (and
    // the worktree files persist) — re-open the SAME session with a continue
    // nudge instead of discarding minutes of tool work on a from-scratch rerun.
    // Continue-gate: progress-based, not count-based — keep resuming while
    // the session keeps growing (the human pattern: press continue as long
    // as something is happening), bounded by 2x the stage budget so a
    // pathologically stuck pair can't wedge a lap forever.
    const continueDeadline = Date.now() + base.timeoutMs * 2;
    let lastGrowth = { file: "", size: -1 };
    for (let resumes = 0; resumes < 8; resumes++) {
      const o = res.outcome;
      const dead =
        (o.kind === "provider_error" && /terminated|timed out|no assistant message/i.test(o.error ?? "")) ||
        o.kind === "timeout";
      if (!dead || !a.sessionDir) break;
      if (Date.now() >= continueDeadline) break;
      const newest = newestSessionFile(a.sessionDir);
      if (!newest) break;
      // progress gate: a resume that writes nothing new cannot fix anything
      let size = -1;
      try { size = statSync(newest).size; } catch {}
      if (newest === lastGrowth.file && size === lastGrowth.size) break;
      lastGrowth = { file: newest, size };
      res = await callPiWithFallback(
        {
          ...base,
          prompt:
            (a.runtimeContext ? a.runtimeContext + "\n\n---\n\n" : "") +
            "Continue from exactly where you left off in this session — complete the outstanding work and produce the required final output.",
          runnerPrefix,
          extraArgs: [...base.extraArgs, "--session", newest],
        },
        a.models
      );
    }
    if (runnerPrefix) await chownBack(stateDir, cfg, [a.cwd]);
    return res;
  };
}

function newestSessionFile(dir: string): string | null {
  try {
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => ({ f, m: statSync(join(dir, f)).mtimeMs }));
    if (files.length === 0) return null;
    files.sort((a, b) => b.m - a.m);
    return join(dir, files[0].f);
  } catch {
    return null;
  }
}

const modelStr = (m: ModelSpec) => `${m.provider}/${m.model}${m.thinking ? `:${m.thinking}` : ""}`;

/**
 * Unparseable review verdicts are re-asked this many times before the text
 * fails closed as REJECT. Flash-tier reviewers occasionally emit prose without
 * the verdict line; a re-ask is cheap next to the repair round a false REJECT
 * burns.
 */
const REVIEW_REASKS = 5;

export interface TickDeps {
  ledger: Ledger;
  gh: GhApi;
  callStage: CallStageFn;
  /** machine factory seam (tests): default opens the lap machine for
   *  cfg.env.mode */
  openMachine?: (cfg: RepoConfig, issue: number, log: (m: string) => void, lapId: number, stateDir: string) => LapMachineLike;
}

/** what a caller hands one lap beyond the issue: the machine-slot lease it
 *  holds (machine modes) — parallel lanes add their context in parallel.ts */
export interface RunLapOpts {
  lease?: SlotLease | null;
  /** parallel mode: the lane this lap runs in (src/parallel.ts) */
  lane?: LaneCtx;
}

/** What a parallel lane hands its lap: the siblings in flight (for the plan
 *  prompt), the repo's merge queue, and the discovery titles siblings filed
 *  this tick (batch dedupe). */
export interface LaneCtx {
  lane: number;
  siblings: () => { number: number; title: string }[];
  mergeQueue: MergeQueue;
  filedThisTick: string[];
}

function prBody(cfg: RepoConfig, issue: IssueLite, plan: string): string {
  return [
    `Closes #${issue.number}`,
    "",
    "🤖 pi-dark-factory lap — planned, implemented, verified, reviewed, and merged unattended.",
    "",
    "## Plan",
    plan.slice(0, 4000),
  ].join("\n");
}


/**
 * Crash reconciliation — the anti-wedge pass. During a tick, ANY in_progress
 * row is by definition an interrupted lap (laps only run inside ticks):
 *  - issue already closed or a PR already merged → the delivery landed; close the books
 *  - attempts at cap → mark blocked and notify (the crash ate the notification)
 *  - otherwise the row stays reclaimable by intake with attempts carried over
 */
async function reconcile(cfg: RepoConfig, deps: TickDeps, stateDir: string) {
  // merge-queue turns a dead process left open (parallel mode): under the
  // repo lock nothing can still hold the queue
  if (deps.ledger.mergeQueueCloseOpen(cfg.repo, "interrupted: the lap's process ended mid-queue") > 0)
    repoReceipt(cfg.slug, stateDir, `NOTE: reconciled ${cfg.slug}'s merge queue — closed turns a dead process left open`);
  const rows = deps.ledger.listIssues(cfg.repo).filter((r) => r.state === "in_progress");
  if (rows.length === 0) return;
  const mergedPrs = await deps.gh.prListMerged(50);
  for (const row of rows) {
    // the lap's process died mid-lap (restart, OOM, kill): close its lap row,
    // and give the issue a last_error, or the block comment and the revive
    // signature both read "unknown failure"
    const dangling = deps.ledger.endDanglingLaps(cfg.repo, row.issue_number, "interrupted", "the lap's process ended mid-lap");
    if (dangling > 0 && !row.last_error) {
      row.last_error = "interrupted: the lap's process ended mid-lap without recording an error (factory restart, OOM or kill)";
      deps.ledger.setIssue(cfg.repo, row.issue_number, { last_error: row.last_error });
    }
    const claimed = (p: { body: string; headRefName: string }) =>
      p.headRefName === branchName(row.issue_number) ||
      new RegExp(`(?:closes?|fixes?|resolves?|implements?)\\s+#?${row.issue_number}\\b`, "i").test(p.body ?? "");
    const delivered = mergedPrs.some(claimed);
    let issueClosed = false;
    try {
      issueClosed = (await deps.gh.issueView(row.issue_number)).state?.toLowerCase() === "closed";
    } catch {
      // unreadable issue — leave the row alone for intake's rules to decide
    }
    if (delivered || issueClosed) {
      if (!issueClosed && delivered) {
        try { await deps.gh.issueClose(row.issue_number); } catch {}
      }
      deps.ledger.setIssue(cfg.repo, row.issue_number, { state: "merged", last_error: null });
      repoReceipt(cfg.slug, stateDir, `NOTE: reconciled #${row.issue_number} — a crashed lap's delivery had landed; ledger set merged`);
      continue;
    }
    if (row.attempts >= cfg.attempts) {
      deps.ledger.setIssue(cfg.repo, row.issue_number, { state: "blocked" });
      try {
        await deps.gh.issueComment(
          row.issue_number,
          blockedComment(cfg, row.issue_number, row.attempts, row.last_error ?? "unknown (crashed lap)", [])
        );
      } catch {}
      repoReceipt(cfg.slug, stateDir, `NOTE: reconciled #${row.issue_number} — crashed lap had exhausted attempts; marked blocked and notified`);
    }
    // else: in_progress + attempts < cap stays reclaimable; intake will pick it up
  }
}

/** fetch + reset main, close the books on crashed laps — once per repo per tick */
export async function prepareRepo(cfg: RepoConfig, stateDir: string, deps: TickDeps): Promise<void> {
  await withSourceLock(cfg.slug, () => ensureSource(stateDir, cfg));
  await reconcile(cfg, deps, stateDir);
}

export async function runLap(cfg: RepoConfig, stateDir: string, deps: TickDeps, issue: IssueLite, opts: RunLapOpts = {}): Promise<string> {
  const n = issue.number;
  const priorRow = deps.ledger.getIssue(cfg.repo, n);
  if (!priorRow) {
    if (!deps.ledger.claim(cfg.repo, n)) return "claimed-elsewhere"; // race
  } // else: reclaim of an interrupted lap — attempts carry over
  const lapId = deps.ledger.startLap(cfg.repo, n);
  if (opts.lease) bindLease(deps.ledger, opts.lease.id, n, lapId);
  const startAttempt = (priorRow?.attempts ?? 0) + 1;
  repoReceipt(cfg.slug, stateDir, `lap #${n} "${issue.title}" (attempt base ${startAttempt}, PR: ${priorRow?.pr ?? "none"})`);

  mkdirSync(issueDir(stateDir, cfg.slug, n), { recursive: true });
  mkdirSync(sessionDirOf(stateDir, cfg.slug, n), { recursive: true });
  const sessDir = sessionDirOf(stateDir, cfg.slug, n);
  const lapStartMs = Date.now();

  // a reclaimed (interrupted) lap reuses its persisted plan instead of re-planning
  let plan: string | null = null;
  const planPath = join(issueDir(stateDir, cfg.slug, n), "plan.md");
  if (existsSync(planPath)) {
    try {
      plan = readFileSync(planPath, "utf8");
    } catch {}
  }

  let pr: number | null = priorRow?.pr ?? null;
  // repair findings outlive the lap: a reclaimed or revived lap starts as a
  // repair round from the last gate/review findings instead of from nothing
  const findingsPath = join(issueDir(stateDir, cfg.slug, n), "findings.md");
  let findings: string | null = null;
  if (existsSync(findingsPath)) {
    try {
      findings = readFileSync(findingsPath, "utf8").trim() || null;
    } catch {}
  }
  const keepFindings = (f: string): string => {
    try {
      writeFileSync(findingsPath, f + "\n");
    } catch {}
    return f;
  };
  let lastError = "attempts exhausted";
  // machine modes (instabox/boxd/daytona/e2b/instavm/docker-cloud): one machine per lap,
  // created lazily by the first stage that needs it (plan, or implement when
  // a reclaimed lap reuses its saved plan) and kept across this lap's repair
  // rounds; the finally below destroys it however the lap ends (a reclaimed
  // lap boots a fresh -g<lapId> machine, so nothing is ever parked for reuse)
  // (cast: the stage closures assign it, which control-flow narrowing can't see)
  let machine = null as LapMachineLike | null;
  const machineMode = isMachineMode(cfg.env.mode);
  const machineLog = (m: string) => repoReceipt(cfg.slug, stateDir, m);
  const openMachine = (): LapMachineLike =>
    deps.openMachine
      ? deps.openMachine(cfg, n, machineLog, lapId, stateDir)
      : openLapMachineFor(cfg, n, machineLog, lapId, stateDir);

  // a stage's ledger row opens BEFORE the stage runs (the dashboard's live
  // stage and real durations read it) and closes however the stage ends:
  // its outcome, or exit "error" when the stage call itself throws
  const runStage = async <R extends PiStageResult>(
    stage: StageName,
    attempt: number,
    models: StageModels,
    fn: () => Promise<R>
  ): Promise<R> => {
    const id = deps.ledger.startStage(cfg.repo, n, lapId, stage, attempt, modelStr(models.base));
    let res: R;
    try {
      res = await fn();
    } catch (e) {
      deps.ledger.endStage(id, "error", null, (e instanceof Error ? e.message : String(e)).slice(0, 500));
      throw e;
    }
    const outcome = res.outcome;
    const tried = (res.modelsTried ?? []).map((t) => ({
      model: modelStr(t.spec),
      outcome: t.outcome,
      ...(t.error ? { error: t.error.slice(0, 300) } : {}),
    }));
    deps.ledger.endStage(
      id,
      outcome.kind,
      // usage from ANY outcome shape that carries it — a truncated/dead
      // stage recording tok=null is the diagnosis blind spot (P0-5)
      ("usage" in outcome ? outcome.usage : null) ?? null,
      outcome.kind === "ok" ? null : "error" in outcome ? outcome.error : outcome.kind,
      tried.length ? JSON.stringify(tried) : null
    );
    // every model out of credit or its key dead: no attempt can succeed, so
    // stop the lap here instead of spending the attempt ladder and the
    // revive fuses on it (one usable model in the chain = a normal failure)
    const billing = billingHold(res);
    if (billing) throw new BillingHoldError(`${stage} stage, every model failed on billing — ${billing}`);
    return res;
  };

  let outcome: string | null = null;
  const pendingDiscoveries: Parameters<typeof fileDiscoveries>[3] = [];
  // where the lap is, for the error path: a lap that throws records the
  // phase it died in instead of vanishing with no outcome and no last_error
  let phase = "plan";

  // web grounding availability for this lap's prompts: instabox machines get
  // the extension through the stage env channel (checkout presence decides);
  // host/compose stages load it from the synced ~/.pi/agent/extensions copy
  const webEnabled =
    (webToggle(cfg).search || webToggle(cfg).fetch) &&
    (isMachineMode(cfg.env.mode) ? extensionPresent() : ensureHostExtension());

  // "where am I" brief builder — the per-stage runtime context every agent
  // gets (prompt preamble; host/compose modes also write it to disk beside
  // the work). Machine modes run every agent stage in the lap's box, plan
  // included, so the brief no longer keys on the stage.
  const uiIssue = isUiIssue(issue);
  const contextFor = (stage: StageName, attempt: number, cwd: string): string =>
    buildRuntimeContext(cfg, {
      repo: cfg.repo,
      slug: cfg.slug,
      issue: n,
      issueTitle: issue.title.slice(0, 120),
      stage,
      attempt,
      attemptsMax: cfg.attempts,
      branch: branchName(n),
      base: cfg.default_branch,
      mode: cfg.env.mode,
      agentsDoc: agentsDocForLap(cfg, cwd, stateDir, (p, e) =>
        repoReceipt(
          cfg.slug,
          stateDir,
          `AGENTS.md read failed (${p}): ${e instanceof Error ? e.message : String(e)} — continuing without the operating rules`
        )
      ),
      where:
        cfg.env.mode === "instabox"
          ? `your own ephemeral InstaBox machine "${machineNameFor(cfg.slug, n, lapId)}" — its own kernel and root; the clone of ${cfg.repo} lives at ${cfg.env.instabox.repo_dir}; gh and the toolchain are preinstalled and signed in`
          : cfg.env.mode === "boxd"
            ? `your own ephemeral boxd microVM "${machineNameFor(cfg.slug, n, lapId)}" — hardware-isolated, its own kernel and root; the clone of ${cfg.repo} lives at ${cfg.env.boxd?.repo_dir}; git, gh, bun and the toolchain are preinstalled`
            : cfg.env.mode === "daytona"
              ? `your own ephemeral Daytona sandbox "${machineNameFor(cfg.slug, n, lapId)}" — its own filesystem and network stack; the clone of ${cfg.repo} lives at ${cfg.env.daytona?.repo_dir}; git, gh (token via env), bun and the toolchain are preinstalled`
              : cfg.env.mode === "e2b"
                ? `your own ephemeral E2B sandbox "${machineNameFor(cfg.slug, n, lapId)}" — a hardware-isolated Firecracker microVM; the clone of ${cfg.repo} lives at ${cfg.env.e2b?.repo_dir}; git, gh (token via env), bun and the toolchain are preinstalled`
                : cfg.env.mode === "instavm"
                  ? `your own ephemeral InstaVM machine "${machineNameFor(cfg.slug, n, lapId)}" — a hardware-isolated microVM with root; the clone of ${cfg.repo} lives at ${cfg.env.instavm?.repo_dir}; git, gh (token via env) and the toolchain are preinstalled`
                  : cfg.env.mode === "docker-cloud"
                    ? dockerCloudRuntimeFacts(cfg, n, lapId).where
                    : cfg.env.mode === "compose"
                  ? `inside the product's own docker compose "worker" service — a root, ephemeral container; the repo and factory state are bind-mounted at their host paths; the model API resolves via the factory-injected host-gateway`
                  : `on the factory VPS as plain processes (no container); the model API resolves via the factory-injected host-gateway`,
      cwd,
      toolchain:
        cfg.env.mode === "instabox"
          ? `whatever the machine snapshot ships — node, git, gh (signed in), curl; network egress allowed`
          : cfg.env.mode === "boxd"
            ? `whatever the snapshot ships — bun, git, gh (token via env), python3, curl; network egress allowed`
            : cfg.env.mode === "daytona"
              ? `whatever the snapshot ships — bun, node, git, gh (token via env), python3, curl; network egress allowed (platform egress policy applies)`
              : cfg.env.mode === "e2b"
                ? `whatever the template ships — bun, node, git, gh (token via env), python3, curl; outbound internet is open`
                : cfg.env.mode === "instavm"
                  ? `whatever the snapshot ships — bun, node, git, gh (token via env), python3, curl; network egress per the platform policy`
                  : cfg.env.mode === "docker-cloud"
                    ? dockerCloudRuntimeFacts(cfg, n, lapId).toolchain
                    : cfg.env.mode === "compose"
                  ? `the worker image provides the runtime; the factory injects git identity + safe.directory and the pi binary at /usr/local/bin/pi; test servers bind INSIDE this container only`
                  : `factory user environment on the VPS: node, bun, git, gh all on PATH`,
      webTools: webEnabled,
      uiLibraries: cfg.ui?.enabled !== false,
      uiIssue,
    });

  try {
  // connection-blip backoff: an attempt that dies within ~2 minutes to a
  // connection-class error (model API/edge hiccup, router pass-through reset)
  // made zero progress — chained insta-fails must not burn the attempt
  // budget, so give the upstream edge a cooldown before the next attempt.
  // Real stage work (gates, reviews, genuine turn failures) takes minutes and
  // never trips this.
  const CONNECTION_BLIP_RE =
    /connection error|connection (terminated|reset)|econn(reset|refused)|socket hang up|fetch failed|terminated/i;
  const RAPID_FAIL_MS = 120_000;
  const BLIP_COOLDOWN_MS = 120_000;
  let prevStart: number | null = null;
  // parallel mode's merge queue: the first rebase conflict of a lap buys one
  // free repair round (the cap grows by one, so every attempt keeps its own
  // artifacts); the second re-plans on fresh main at a normal attempt's cost
  let bonusAttempts = 0;
  let rebaseConflicts = 0;

  outer: for (let attempt = startAttempt; attempt <= cfg.attempts + bonusAttempts; attempt++) {
    if (
      prevStart !== null &&
      Date.now() - prevStart < RAPID_FAIL_MS &&
      CONNECTION_BLIP_RE.test(lastError)
    ) {
      repoReceipt(
        cfg.slug,
        stateDir,
        `attempt ${attempt - 1} died fast to a connection-class error — cooling down ${BLIP_COOLDOWN_MS / 1000}s before attempt ${attempt} (blips shouldn't burn the attempt budget)`
      );
      await new Promise((r) => setTimeout(r, BLIP_COOLDOWN_MS));
    }
    prevStart = Date.now();
    deps.ledger.setIssue(cfg.repo, n, { attempts: attempt });
    const runTag = `${attempt}-${Date.now().toString(36)}`;
    repoReceipt(cfg.slug, stateDir, `lap #${n} attempt ${attempt}/${cfg.attempts + bonusAttempts}${findings ? " (repair)" : ""}${bonusAttempts > 0 ? ` (cap +${bonusAttempts}: free rebase-conflict repair)` : ""}`);

    // ---- PLAN (once per issue; retries on later attempts if it failed).
    // Machine modes plan inside the lap's machine like every other agent
    // stage, bash included: a planner misled by a page it fetched acts in a
    // disposable box, not on the VPS next to every key the factory holds.
    // The machine created here serves implement and review too, and the
    // driver undoes whatever the planner changed in the clone (PDF_RESTORE).
    phase = "plan";
    if (plan === null) {
      const models = resolveModels(cfg, "plan");
      const planPrompt = buildPlanPrompt(cfg, issue, { previousFailure: findings, siblings: opts.lane?.siblings() });
      const res = await runStage("plan", attempt, models, async (): Promise<PiStageResult> => {
        if (machineMode) {
          machine ??= openMachine();
          const machRes = (await machine.callStage("plan", {
            models,
            prompt: contextFor("plan", attempt, repoDirFor(cfg)) + "\n\n---\n\n" + planPrompt,
            systemPrompt: PLANNER_SYSTEM,
            tools: stageTools(cfg, "plan", extensionPresent()),
            extraArgs: cfg.pi.extra_args,
            timeoutMs: stageMinutes(cfg, "plan") * 60_000,
          })) as PiStageResult & { raw?: string };
          if (machRes.raw) writeFileSync(join(issueDir(stateDir, cfg.slug, n), `plan-${attempt}.jsonl`), machRes.raw);
          return machRes;
        } else {
          const src = join(stateDir, "repos", cfg.slug, "source");
          return deps.callStage("plan", {
            models,
            prompt: planPrompt,
            systemPrompt: PLANNER_SYSTEM,
            cwd: src,
            tools: stageTools(cfg, "plan", ensureHostExtension()),
            sessionDir: sessDir,
            name: `pdf-${cfg.slug}-${n}-plan-${runTag}`,
            runtimeContext: contextFor("plan", attempt, src),
          });
        }
      });
      if (res.outcome.kind !== "ok") {
        lastError = `plan stage failed: ${"error" in res.outcome ? res.outcome.error : res.outcome.kind}`;
        deps.ledger.setIssue(cfg.repo, n, { last_error: lastError });
        repoReceipt(cfg.slug, stateDir, `attempt ${attempt} failed at plan: ${lastError}`);
        continue outer;
      }
      const parsed = parsePlan(res.outcome.text);
      if (parsed.kind === "no_action") {
        deps.ledger.setIssue(cfg.repo, n, { state: "no_action", last_error: null });
        try { await deps.gh.issueComment(n, noActionComment(parsed.reason ?? "")); } catch {}
        deps.ledger.endLap(lapId, "no_action", parsed.reason);
        repoReceipt(cfg.slug, stateDir, `lap #${n} → NO_ACTION: ${parsed.reason}`);
        outcome = "no_action";
        break outer;
      }
      if (parsed.kind === "insufficient_context") {
        // The planner needs a product decision from the issue author. Park the
        // issue on GitHub under the gate label and drop the claim — the label
        // alone keeps intake away, so a fresh lap (with a clean attempt count)
        // starts the moment the human answers and removes it.
        deps.ledger.endLap(lapId, "needs_context", parsed.question);
        try {
          await deps.gh.issueComment(n, needsContextComment(cfg, n, parsed.question ?? "", parsed.assumptions ?? ""));
          await deps.gh.issueAddLabels(n, [NEEDS_INFO_LABEL]);
        } catch {}
        deps.ledger.dropIssue(cfg.repo, n);
        repoReceipt(cfg.slug, stateDir, `lap #${n} NEEDS_CONTEXT (parked under ${NEEDS_INFO_LABEL}): ${parsed.question}`);
        outcome = "needs_context";
        break outer;
      }
      plan = parsed.plan!;
      writeFileSync(join(issueDir(stateDir, cfg.slug, n), "plan.md"), plan);
    }

    // ---- IMPLEMENT (machine mode: the machine's clone IS the worktree —
    // created once, reused across repairs; the machine runs the same gates
    // and pushes the branch itself)
    phase = "implement";
    const implModels = resolveModels(cfg, "implement");
    const implPrompt = buildImplementPrompt(cfg, issue, plan, { attempt, findings });
    let worktree: string | null = null;
    const implRes = await runStage("implement", attempt, implModels, async (): Promise<PiStageResult> => {
      if (machineMode) {
        machine ??= openMachine();
        // a platform failure (transport down, machine cap) throws
        // InfraUnavailableError — the lap-level catch defers it, wherever the
        // lap meets it (here, verify's in-box scenario, or review)
        const machRes = (await machine.callStage("implement", {
          models: implModels,
          prompt:
            contextFor("implement", attempt, repoDirFor(cfg)) + "\n\n---\n\n" + implPrompt,
          systemPrompt: IMPLEMENTER_SYSTEM,
          tools: stageTools(cfg, "implement", extensionPresent()),
          extraArgs: cfg.pi.extra_args,
          timeoutMs: stageMinutes(cfg, "implement") * 60_000,
        })) as PiStageResult & { raw?: string };
        if (machRes.raw) writeFileSync(join(issueDir(stateDir, cfg.slug, n), `implement-${attempt}.jsonl`), machRes.raw);
        return machRes;
      } else {
        worktree = await withSourceLock(cfg.slug, () => addWorktree(stateDir, cfg, n));
        return deps.callStage("implement", {
          models: implModels,
          prompt: implPrompt,
          runtimeContext: contextFor("implement", attempt, worktree),
          systemPrompt: IMPLEMENTER_SYSTEM,
          cwd: worktree,
          tools: stageTools(cfg, "implement", ensureHostExtension()),
          sessionDir: sessDir,
          name: `pdf-${cfg.slug}-${n}-impl-${runTag}`,
        });
      }
    });
    if (implRes.outcome.kind !== "ok") {
      lastError = `implement stage failed: ${"error" in implRes.outcome ? implRes.outcome.error : implRes.outcome.kind}`;
      deps.ledger.setIssue(cfg.repo, n, { last_error: lastError });
      repoReceipt(cfg.slug, stateDir, `attempt ${attempt} failed at implement: ${lastError}`);
      continue outer;
    }

    // deterministic post-gates — self-report is never trusted. Machine mode
    phase = "changed gate (fetch/push)";
    // already enforced cleanliness + commit-count inside the machine (their
    // failure failed the stage); the host re-judges the pushed branch from
    // its own git truth. Gate failures carry a repair directive into the next
    // attempt's findings either way — the machine's clone persists across
    // repair rounds, so the directive points the implementer back at it.
    let paths: string[];
    if (machine) {
      await withSourceLock(cfg.slug, () => fetchBranch(stateDir, cfg, n));
      const src = sourceDir(stateDir, cfg.slug);
      // ref reads under the source lock too: parallel lanes fetch into the
      // same source/.git, and a read racing a fetch's ref update misjudges
      const ahead = await withSourceLock(cfg.slug, () => commitsAheadRef(src, cfg.default_branch, branchName(n)));
      if (ahead === 0) {
        lastError = "machine pushed no commits ahead of base — nothing was implemented";
        findings = keepFindings("The changed gate rejected your previous attempt: no commit was pushed on top of " + cfg.default_branch + " — nothing was implemented. Your clone persists in the machine at " + repoDirFor(cfg) + ": implement the issue per the plan and COMMIT the changes (git add -A && git commit). The stage driver pushes for you once the tree is clean.");
        deps.ledger.setIssue(cfg.repo, n, { last_error: lastError });
        repoReceipt(cfg.slug, stateDir, `attempt ${attempt} failed at changed gate: ${lastError}`);
        continue outer;
      }
      paths = await withSourceLock(cfg.slug, () => changedPathsFromRef(src, cfg.default_branch, branchName(n)));
    } else {
      const dirty = await uncommitted(worktree!);
      if (dirty.length > 0) {
        lastError = `implementer left ${dirty.length} uncommitted change(s): ${dirty.slice(0, 5).join(" | ")}`;
        findings = keepFindings(`The changed gate rejected your previous attempt: you left ${dirty.length} uncommitted change(s) (${dirty.slice(0, 5).join(", ")}). Your edits persist in the worktree — run git status, finish the work, and git add -A && git commit EVERYTHING before you finish. An attempt that ends with uncommitted changes is discarded as if it did nothing.`);
        deps.ledger.setIssue(cfg.repo, n, { last_error: lastError });
        repoReceipt(cfg.slug, stateDir, `attempt ${attempt} failed at changed gate: ${lastError}`);
        continue outer;
      }
      const ahead = await commitsAhead(worktree!, cfg.default_branch);
      if (ahead === 0) {
        lastError = "no commits ahead of base — nothing was implemented";
        findings = keepFindings(`The changed gate rejected your previous attempt: no commits ahead of ${cfg.default_branch} — nothing was implemented. Implement the issue per the plan and COMMIT the changes (git add -A && git commit) before you finish.`);
        deps.ledger.setIssue(cfg.repo, n, { last_error: lastError });
        repoReceipt(cfg.slug, stateDir, `attempt ${attempt} failed at changed gate: ${lastError}`);
        continue outer;
      }
      paths = await changedPaths(worktree!, cfg.default_branch);
      await pushBranch(worktree!, n);
    }
    if (lockfileOnly(paths)) {
      lastError = `only lockfiles changed (${paths.join(", ")})`;
      findings = keepFindings(`The changed gate rejected your previous attempt: only lockfiles changed (${paths.join(", ")}). The commit gate needs the actual implementation committed on top of the base branch.`);
      deps.ledger.setIssue(cfg.repo, n, { last_error: lastError });
      repoReceipt(cfg.slug, stateDir, `attempt ${attempt} failed at changed gate: ${lastError}`);
      continue outer;
    }

    if (pr === null) {
      phase = "pr create";
      pr = await deps.gh.prCreate(branchName(n), cfg.default_branch, `[#${n}] ${issue.title}`, prBody(cfg, issue, plan));
      deps.ledger.setIssue(cfg.repo, n, { branch: branchName(n), pr });
      repoReceipt(cfg.slug, stateDir, `lap #${n} opened PR #${pr}`);
    }

    // ---- VERIFY (all deterministic)
    phase = "verify";
    const v = await runVerify(cfg, deps.gh, {
      stateDir,
      issue: n,
      issueInfo: { title: issue.title, body: issue.body },
      worktree: worktree ?? undefined,
      machine: machine ?? undefined,
      pr,
      attempt,
      lapId,
    });
    if (!v.pass) {
      // receipt/ledger get the one-line summary; the repair round gets FULL
      // reproduction evidence (failing probe's command, expect, and the
      // actual response body) — the agent reproduces instead of guessing
      const summary = v.failures.map((f) => `[${f.gate}] ${f.detail}`).join("\n");
      findings = keepFindings(
        v.failures.map((f) => `[${f.gate}] ${f.detail}${f.repair ? "\n" + f.repair : ""}`).join("\n\n")
      );
      lastError = `verification failed:\n${summary}`;
      deps.ledger.setIssue(cfg.repo, n, { last_error: lastError });
      repoReceipt(cfg.slug, stateDir, `attempt ${attempt} failed at verify: ${summary.replace(/\n/g, " ; ")}`);
      continue outer;
    }
    if (v.provenance) {
      const head = (v.provenance.worktreeHead ?? v.provenance.prHead ?? "?").slice(0, 10);
      repoReceipt(cfg.slug, stateDir, `attempt ${attempt} verify green — HEAD=${head} PR-head=${(v.provenance.prHead ?? "?").slice(0, 10)} evidence=${v.provenance.sidecar}${v.structure ? `; ${v.structure.summary.split(" — ")[0]}` : ""}${v.ui ? `; ${v.ui.summary}` : ""}${v.visual ? `; ${v.visual.summary}` : ""}`);
    }

    // ---- REVIEW (independent, read-only; unparseable/visual-missing → re-ask up to 5× → fail closed as REJECT)
    phase = "review";
    const revModels = resolveModels(cfg, "review");
    let reviewVisual = v.visual
      ? { ...v.visual, ...(v.visual.dir ? { dir: resolve(v.visual.dir) } : {}) }
      : undefined;
    if (machine && reviewVisual && (reviewVisual.shots?.length ?? 0) > 0) {
      try {
        reviewVisual = await shipVisualEvidence(machine, reviewVisual, n);
        repoReceipt(cfg.slug, stateDir, `lap #${n} shipped ${reviewVisual.shots.length} screenshot(s) into the review machine at ${reviewVisual.dir}`);
      } catch (e) {
        const msg = String(e instanceof Error ? e.message : e);
        // a platform/transport failure is infra, not the work: let the
        // lap-level handler drop the claim and preserve the attempt budget.
        // Only genuine local evidence errors (missing/oversized PNG) burn an
        // attempt here.
        const infra = visualEvidenceInfraError(e);
        if (infra) throw infra;
        lastError = `review evidence transport failed: ${msg.slice(0, 300)}`;
        deps.ledger.setIssue(cfg.repo, n, { last_error: lastError });
        repoReceipt(cfg.slug, stateDir, `lap #${n} failed at review evidence transport: ${lastError}`);
        continue outer;
      }
    }
    const revPrompt = buildReviewPrompt(cfg, issue, {
      plan,
      scenarioSummary:
        scenarioSummary(v.scenarios) +
        (v.e2e ? `\n${v.e2e.summary}` : "") +
        (v.structure ? `\n${v.structure.summary}` : "") +
        (v.ui ? `\n${v.ui.summary}` : "") +
        (reviewVisual ? `\n${reviewVisual.summary}` : ""),
      attempt,
      visual: reviewVisual
        ? {
            pass: reviewVisual.pass,
            summary: reviewVisual.summary,
            dir: reviewVisual.dir,
            shots: reviewVisual.shots,
          }
        : undefined,
      uiTouched: !!v.ui?.files.length || !!reviewVisual,
    });
    const reviewContext = contextFor("review", attempt, machine ? repoDirFor(cfg) : worktree!);
    const callReview = (extra = "") =>
      machine
        ? machine.callStage("review", {
            models: revModels,
            prompt: reviewContext + "\n\n---\n\n" + revPrompt + extra,
            systemPrompt: REVIEWER_SYSTEM,
            // explicit list (was implicit before: the machine reviewer ran on
            // pi's own defaults) — keeps review read-only AND web-grounded
            tools: stageTools(cfg, "review", extensionPresent()),
            timeoutMs: stageMinutes(cfg, "review") * 60_000,
          })
        : deps.callStage("review", {
            models: revModels,
            prompt: revPrompt + extra,
            systemPrompt: REVIEWER_SYSTEM,
            cwd: worktree!,
            tools: stageTools(cfg, "review", ensureHostExtension()),
            sessionDir: sessDir,
            name: `pdf-${cfg.slug}-${n}-rev-${runTag}`,
            runtimeContext: reviewContext,
          });
    let revRes = await runStage("review", attempt, revModels, () => callReview());
    {
      const raw = (revRes as PiStageResult & { raw?: string }).raw;
      if (raw) writeFileSync(join(issueDir(stateDir, cfg.slug, n), `review-${attempt}.jsonl`), raw);
    }
    let reask = 0;
    const reviewReaskReason = (text: string): "unparseable" | "visual" | null => {
      const verdict = parseVerdict(text).verdict;
      if (verdict === "unparseable") return "unparseable";
      if (reviewVisual && verdict === "approve" && parseVisualVerdict(text) === "missing") return "visual";
      return null;
    };
    while (revRes.outcome.kind === "ok" && reask < REVIEW_REASKS) {
      const reason = reviewReaskReason(revRes.outcome.text);
      if (!reason) break;
      reask++;
      repoReceipt(
        cfg.slug,
        stateDir,
        `lap #${n} ${reason === "unparseable" ? "review verdict unparseable" : "APPROVE without VISUAL: PASS"} — re-ask ${reask}/${REVIEW_REASKS}`
      );
      const extra =
        reason === "visual"
          ? "\n\n## Reviewer correction\nYour previous reply APPROVED but did not include the required `## Visual review` section with `VISUAL: PASS` or `VISUAL: FAIL`. Re-open every screenshot listed above and reply again with the verdict and the visual section."
          : "";
      revRes = await runStage("review", attempt, revModels, () => callReview(extra));
    }
    if (revRes.outcome.kind !== "ok") {
      lastError = `review stage failed: ${"error" in revRes.outcome ? revRes.outcome.error : revRes.outcome.kind}`;
      deps.ledger.setIssue(cfg.repo, n, { last_error: lastError });
      repoReceipt(cfg.slug, stateDir, `attempt ${attempt} failed at review: ${lastError}`);
      continue outer;
    }
    const verdict = parseVerdict(revRes.outcome.text);
    if (verdict.verdict === "unparseable") {
      verdict.verdict = "reject";
      verdict.findings = "review verdict unparseable after " + REVIEW_REASKS + " re-asks — failing closed:\n" + revRes.outcome.text.slice(0, 1500);
    }
    // the visual review gate: when verify captured screenshots, an APPROVE
    // must carry an explicit VISUAL: PASS. Missing or FAIL fails closed.
    if (reviewVisual && verdict.verdict === "approve") {
      const visualVerdict = parseVisualVerdict(revRes.outcome.text);
      if (visualVerdict !== "pass") {
        verdict.verdict = "reject";
        verdict.findings =
          (visualVerdict === "fail"
            ? "The reviewer returned VISUAL: FAIL — the visual review gate rejects this UI change.\n"
            : "The reviewer APPROVED without the required `VISUAL: PASS` line in its `## Visual review` section — the visual gate fails closed.\n") +
          verdict.findings;
        repoReceipt(cfg.slug, stateDir, `lap #${n} visual review gate: ${visualVerdict === "fail" ? "VISUAL: FAIL" : "VISUAL verdict missing"} — rejected`);
      }
    }
    // the review lands on the PR itself: verdict + full reviewer text, for
    // every attempt (approve or reject) — the PR thread is the audit trail
    // humans actually read. A failed comment never fails the lap.
    try {
      const reviewBody = [
        `## Factory review — issue #${n}, attempt ${attempt}/${cfg.attempts} — VERDICT: ${verdict.verdict.toUpperCase()}`,
        "",
        revRes.outcome.text.slice(0, 30_000) + (revRes.outcome.text.length > 30_000 ? "\n\n…(truncated at 30k chars — full text in the factory's session records)" : ""),
        "",
        "<sub>Posted automatically by the pi-dark-factory review stage (read-only reviewer). Findings ride the normal repair loop; DISCOVERIES are harvested separately.</sub>",
      ].join("\n");
      await deps.gh.issueComment(pr, reviewBody);
    } catch {}

    // discoveries harvest (archon-steal #4): persisted per attempt, never
    // gating — the discoveries verb is the publication gate
    const discoveries = parseDiscoveries(revRes.outcome.text);
    if (discoveries.length > 0) {
      try {
        writeFileSync(
          join(issueDir(stateDir, cfg.slug, n), `discoveries-${attempt}.json`),
          JSON.stringify({ attempt, recordedAt: new Date().toISOString(), discoveries }, null, 2) + "\n"
        );
      } catch {}
    }
    if (cfg.discoveries?.auto_file && discoveries.length > 0) {
      // Recursion gate (owner policy 2026-11-02): a DISCOVERY lap never
      // auto-files. The first 36 hours of harvests measured 72–90% filed by
      // discovery-fix laps themselves — reviews re-reading the adjacent code
      // and filing "the same class at the sibling call site" seconds before
      // their own merge, which pushed whole roadmaps (jetpack: zero product
      // work for ~25h) behind self-propagating chains. The review text with
      // any findings still lands on the PR above (the audit trail), and a
      // fix that did not fix rides the reject→repair loop — nothing of
      // value is lost by refusing to mint issues here.
      const parentIsDiscovery = (issue.labels ?? []).includes(DISCOVERY_LABEL);
      if (parentIsDiscovery) {
        repoReceipt(cfg.slug, stateDir, `discoveries from discovery lap #${n} withheld (recursion gate): ${discoveries.map((d) => d.title).join("; ").slice(0, 200)}`);
      } else if (opts.lane) {
        // parallel mode files at lap end, deduped against what sibling lanes
        // filed this tick (their reviews often report the same bug)
        pendingDiscoveries.push(...discoveries.map((d) => ({ issue: n, attempt, ...d })));
      } else
        try {
          const filed = await fileDiscoveries(stateDir, cfg.slug, deps.gh, discoveries.map((d) => ({ issue: n, attempt, ...d })));
          if (filed.length > 0)
            repoReceipt(cfg.slug, stateDir, `discoveries auto-filed ${filed.length}: ${filed.map((f) => f.title).join("; ").slice(0, 200)}`);
        } catch (e) {
          repoReceipt(cfg.slug, stateDir, `discoveries auto-file errored (harvest preserved): ${e instanceof Error ? e.message : e}`);
        }
    }
    // merge only on an explicit APPROVE — anything else is a reject, so a
    // verdict value this code never anticipated fails closed, not open
    if (verdict.verdict !== "approve") {
      findings = keepFindings(verdict.findings);
      lastError = `review rejected:\n${findings}`;
      deps.ledger.setIssue(cfg.repo, n, { last_error: lastError });
      repoReceipt(cfg.slug, stateDir, `attempt ${attempt} failed at review: REJECT — ${findings.replace(/\n/g, " ; ").slice(0, 300)}`);
      continue outer;
    }

    // ---- MERGE (all gates green + APPROVE)
    phase = "merge";
    if (opts.lane && machine) {
      // parallel mode: land through the repo's merge queue — one merge at a
      // time, each on a branch that contains the CURRENT main and was
      // verified there (docs/parallel-mode.md, "Merge queue")
      const landing = await opts.lane.mergeQueue.run(n, lapId, (set) =>
        landViaQueue({ cfg, stateDir, deps, n, pr: pr!, machine: machine!, verified: v, attempt, lapId, issueInfo: { title: issue.title, body: issue.body }, set })
      );
      if (landing.kind === "merged") {
        opts.lane.mergeQueue.noteMerged(n, issue.title);
      } else if (landing.kind === "refused") {
        lastError = landing.error;
        deps.ledger.setIssue(cfg.repo, n, { last_error: lastError });
        repoReceipt(cfg.slug, stateDir, `attempt ${attempt} failed at merge: ${lastError}`);
        continue outer;
      } else if (landing.kind === "verify") {
        findings = keepFindings(landing.findings);
        lastError = `verification failed after rebasing onto ${cfg.default_branch}:\n${landing.summary}`;
        deps.ledger.setIssue(cfg.repo, n, { last_error: lastError });
        repoReceipt(cfg.slug, stateDir, `attempt ${attempt} failed re-verify after the merge-queue rebase: ${landing.summary.replace(/\n/g, " ; ")}`);
        continue outer;
      } else {
        rebaseConflicts++;
        const ahead = opts.lane.mergeQueue.mergedSince(prevStart ?? 0).filter((m) => m.issue !== n);
        const aheadText = ahead.length ? ahead.map((m) => `#${m.issue} "${m.title}"`).join(", ") : `other work on ${cfg.default_branch}`;
        if (rebaseConflicts === 1) {
          bonusAttempts++;
          findings = keepFindings(
            `The merge queue could not rebase your branch onto the current origin/${cfg.default_branch}: ${aheadText} merged first and conflicts with your change in ${landing.files.join(", ") || "(paths not reported)"}.\n` +
              `Your clone persists in the machine at ${repoDirFor(cfg)}. Run \`git fetch origin && git rebase origin/${cfg.default_branch}\`, resolve every conflict so BOTH changes survive (keep their behavior and yours), \`git add\` the files, \`git rebase --continue\`, and make sure the project still builds and its tests pass. The stage driver force-pushes the result.`
          );
          lastError = `rebase conflict with ${cfg.default_branch} in ${landing.files.join(", ")}`;
          deps.ledger.setIssue(cfg.repo, n, { last_error: lastError });
          repoReceipt(cfg.slug, stateDir, `rebase conflict on #${n} (${landing.files.join(", ").slice(0, 200)}) after ${aheadText.slice(0, 200)} — one free repair round (the attempt cap grows by one)`);
        } else {
          // second conflict: the plan itself is stale — re-plan on fresh main
          supersedeIssueFiles(stateDir, cfg.slug, n, ["plan.md"]);
          plan = null;
          const reset = await machine.bash(
            buildMachineEnvFile(cfg, { gates: false, branch: branchName(n), base: cfg.default_branch }) + "\n" + resetToBaseScriptFor(cfg, branchName(n)),
            { timeoutMs: 5 * 60_000 }
          );
          if (reset.code !== 0 || !reset.stdout.includes("PDFRESET_OK")) {
            const detail = (reset.stderr.trim() || reset.stdout.trim()).slice(0, 300);
            if (reset.code === 255 || reset.code === 125 || isInfraTransportText(detail))
              throw new InfraUnavailableError(`machine unavailable while resetting #${n} to ${cfg.default_branch}: ${detail}`, "ssh");
            throw new Error(`could not reset the branch to ${cfg.default_branch} in the machine: ${detail}`);
          }
          findings = keepFindings(
            `Re-planned on a fresh origin/${cfg.default_branch} after two rebase conflicts (last: ${landing.files.join(", ")}; merged ahead: ${aheadText}). The previous plan and branch were retired: plan against the code as it is NOW.`
          );
          lastError = `two rebase conflicts with ${cfg.default_branch} — re-planning on fresh ${cfg.default_branch}`;
          deps.ledger.setIssue(cfg.repo, n, { last_error: lastError });
          repoReceipt(cfg.slug, stateDir, `second rebase conflict on #${n} — plan retired, branch reset to ${cfg.default_branch}, re-planning (normal attempt)`);
        }
        continue outer;
      }
    } else {
      // TOCTOU guard: merge exactly the sha verify probed. No anchor (verify
      // could not read the PR head) now holds the merge — it used to skip the
      // check and merge whatever the head was — and GitHub enforces the sha
      // itself (--match-head-commit), closing the window between this re-read
      // and the merge call. (archon-steal #6; a gh blip here costs one
      // attempt, not a wrong merge)
      const probedHead = v.provenance?.prHead ?? null;
      const nowHead = probedHead ? await deps.gh.prHeadSha(pr).catch(() => null) : null;
      if (!probedHead || nowHead !== probedHead) {
        lastError = probedHead
          ? `merge refused: PR #${pr} head moved after verify (${probedHead.slice(0, 10)} -> ${nowHead?.slice(0, 10) ?? "unknown"})`
          : `merge refused: verify could not read PR #${pr}'s head sha, so there is no anchor to merge against`;
        deps.ledger.setIssue(cfg.repo, n, { last_error: lastError });
        repoReceipt(cfg.slug, stateDir, `attempt ${attempt} failed at merge: ${lastError}`);
        continue outer;
      }
      await deps.gh.prMerge(pr, cfg.merge.method, cfg.merge.delete_branch, probedHead);
    }
    // the delivery landed: nothing after this line may route the lap into the
    // error path (a failed cleanup would leave a merged issue booked as an error)
    phase = "post-merge";
    try {
      const iv = await deps.gh.issueView(n);
      if (iv.state?.toLowerCase() === "open") await deps.gh.issueClose(n);
    } catch {}
    if (machine) {
      // the machine's clone was the worktree — the host has nothing to clean;
      // the machine itself is destroyed in the finally below
    } else {
      // root-written files from containerized stages would EACCES the
      // host-side worktree removal — hand ownership back first
      await chownBack(stateDir, cfg, [worktreeDir(stateDir, cfg.slug, n)]);
      try {
        await withSourceLock(cfg.slug, () => removeWorktree(stateDir, cfg, n, { deleteBranch: true }));
      } catch (e) {
        repoReceipt(cfg.slug, stateDir, `lap #${n} merged, but removing its worktree failed (cleanup only): ${e instanceof Error ? e.message.slice(0, 200) : e}`);
      }
    }
    deps.ledger.setIssue(cfg.repo, n, { state: "merged", last_error: null });
    deps.ledger.endLap(lapId, "merged", `PR #${pr}`);
    repoReceipt(cfg.slug, stateDir, `lap #${n} MERGED via PR #${pr} (squash) — ledger closed`);
    try { await deps.gh.issueComment(n, mergedComment(cfg, pr, n)); } catch {}
    // post-merge regression pass (archon-steal #1, report-only): re-probe the
    // merged main — the one tree no gate has seen when humans push between
    // laps. A failure files one deduped evidence issue; the chain moves on.
    // Host/compose only: machine-mode repos already verify each lap inside
    // their own box, and running their scenario here would put product code
    // on the VPS (and file false regressions wherever the VPS lacks the box's
    // toolchain — boxd repos used to slip through an instabox-only exclusion)
    if ((cfg.env.mode === "host" || cfg.env.mode === "compose") && (cfg.scenario.runtime || cfg.scenario.holdout)) {
      try {
        const reg = await runPostMergeRegression(cfg, deps.gh, { stateDir, pr });
        const line = reg.pass
          ? `post-merge regression: main green — ${reg.summary.replace(/\n/g, " ; ")}`
          : `post-merge regression: REGRESSION on main — ${reg.summary.replace(/\n/g, " ; ")}${reg.issue ? ` (issue #${reg.issue})` : ""}`;
        repoReceipt(cfg.slug, stateDir, line);
      } catch (e) {
        repoReceipt(cfg.slug, stateDir, `post-merge regression pass errored (chain unaffected): ${e instanceof Error ? e.message : e}`);
      }
    }
    // acceptance extras (docs/acceptance.md): the penthera security scan of
    // merged main — every mode, report-only, individually caught (the chain
    // always moves on). The e2e suite is a verify-stage gate, not post-merge.
    if (cfg.acceptance?.security) {
      try {
        const extra = await runPostMergeExtras(cfg, deps.gh, { stateDir, pr, openMachineFor: (c, log) => openLapMachineFor(c, 0, log, 0, stateDir) });
        if (extra) repoReceipt(cfg.slug, stateDir, `post-merge extras: ${extra}`);
      } catch (e) {
        repoReceipt(cfg.slug, stateDir, `post-merge extras errored (chain unaffected): ${e instanceof Error ? e.message.slice(0, 200) : e}`);
      }
    }
    outcome = "merged";
    break outer;
  }

  if (outcome === null) {
    // attempts exhausted — blocked and notified; auto-revive (later ticks,
    // daily cap + stagnation breaker) decides whether it gets a new budget
    deps.ledger.setIssue(cfg.repo, n, { state: "blocked", last_error: lastError });
    try {
      await deps.gh.issueComment(n, blockedComment(cfg, n, cfg.attempts, lastError, []));
    } catch {}
    deps.ledger.endLap(lapId, "blocked", lastError);
    repoReceipt(cfg.slug, stateDir, `lap #${n} BLOCKED after ${cfg.attempts} attempts: ${lastError.replace(/\n/g, " ; ").slice(0, 300)}`);
    outcome = "blocked";
  }
  } catch (e) {
    if (e instanceof InfraUnavailableError) {
      // the PLATFORM failed (exec/ssh transport down, org machine cap), not the
      // work — at implement, in verify's in-box scenario, or at review (only
      // implement used to be covered; a review-time transport error threw out
      // of the lap, burned the attempt and re-booted a box into the same dead
      // platform). Burning attempts there is pure churn (reins 2026-11-05:
      // three laps, three machines, three minutes), so defer: drop the claim,
      // keep the attempt budget, let the next tick re-claim fresh.
      lastError = `platform unavailable: ${e.message}`;
      deps.ledger.endLap(lapId, "infra_deferred", lastError);
      deps.ledger.dropIssue(cfg.repo, n);
      repoReceipt(cfg.slug, stateDir, `lap #${n} DEFERRED — ${lastError.slice(0, 220)}; attempt budget preserved, next tick re-claims fresh`);
      outcome = "infra_deferred";
    } else if (e instanceof BillingHoldError) {
      // the provider account, not the work: refund the attempt, pause the
      // repo with the reason in the marker, and wait for a human. Comments on
      // the issue would not notify anyone (the factory posts as the owner).
      lastError = `billing hold: ${e.message}`;
      const used = deps.ledger.getIssue(cfg.repo, n)?.attempts ?? 0;
      deps.ledger.setIssue(cfg.repo, n, { attempts: Math.max(0, used - 1), last_error: lastError });
      deps.ledger.endLap(lapId, "billing_hold", lastError);
      try {
        writeFileSync(join(stateDir, "repos", cfg.slug, "paused"), `${new Date().toISOString()} ${lastError.slice(0, 500)}\n`);
      } catch {}
      repoReceipt(cfg.slug, stateDir, `BILLING HOLD on ${cfg.slug} at #${n}: ${e.message.slice(0, 260)} — ${cfg.slug} is paused and the attempt refunded; top up the provider or fix the key, then: dark-factory unpause ${cfg.slug}`);
      outcome = "billing_hold";
    } else {
      // Anything else (a git push, a GitHub API call, a full disk) used to
      // escape the lap with no outcome and no last_error while the attempt
      // stayed spent: 206 of the 908 laps in the week to 2026-11-09 ended that
      // way, and three in a row blocked an issue as "unknown failure", which
      // the stagnation breaker then parked until a human came. The attempt
      // still counts (a persistent failure after implement must not buy
      // unlimited implement stages); the error is now booked like any failed
      // attempt, and the chain retries the issue next tick, not right away.
      const msg = e instanceof Error ? e.message : String(e);
      lastError = `lap aborted at ${phase}: ${msg}`.slice(0, 2000);
      const used = deps.ledger.getIssue(cfg.repo, n)?.attempts ?? 0;
      if (phase === "post-merge") {
        // the PR merged before the error: the delivery stands
        deps.ledger.setIssue(cfg.repo, n, { state: "merged", last_error: null });
        deps.ledger.endLap(lapId, "merged", `PR #${pr} (post-merge step failed: ${msg.slice(0, 200)})`);
        repoReceipt(cfg.slug, stateDir, `lap #${n} MERGED via PR #${pr}; a post-merge step failed: ${msg.slice(0, 200)}`);
        outcome = "merged";
      } else if (used >= cfg.attempts) {
        deps.ledger.setIssue(cfg.repo, n, { state: "blocked", last_error: lastError });
        try {
          await deps.gh.issueComment(n, blockedComment(cfg, n, used, lastError, []));
        } catch {}
        deps.ledger.endLap(lapId, "blocked", lastError);
        repoReceipt(cfg.slug, stateDir, `lap #${n} BLOCKED after ${used} attempts — the last one ${lastError.replace(/\n/g, " ; ").slice(0, 300)}`);
        outcome = "blocked";
      } else {
        deps.ledger.setIssue(cfg.repo, n, { last_error: lastError });
        deps.ledger.endLap(lapId, "error", lastError);
        repoReceipt(cfg.slug, stateDir, `lap #${n} ERROR — ${lastError.replace(/\n/g, " ; ").slice(0, 300)} (attempt ${used}/${cfg.attempts} spent; the issue stays claimable)`);
        outcome = "error";
      }
    }
  } finally {
    // a stage that printed a secret (env dump, a failing command echoing its
    // arguments, a prompt-injected exfiltration) leaves it in the session
    // transcript. Receipt the NAMES so the operator can rotate; only a value
    // committed into the branch fails the lap (verify's secret-leak gate).
    try {
      const leaked = scanSessionDirForSecrets(sessDir, readDeclaredRepoSecrets(stateDir, cfg), { sinceMs: lapStartMs });
      if (leaked.length > 0)
        repoReceipt(
          cfg.slug,
          stateDir,
          `secret-leak-suspected: stage sessions for #${n} contain ${leaked.join(", ")} — rotate the credential(s); values may already be in the model provider's logs`
        );
    } catch {
      // a scan failure must never mask the lap's outcome
    }
    // every lap that ends in this process destroys its machine — one that
    // threw included: a reclaimed lap boots a fresh -g<lapId> machine, so a
    // parked box was never reused, only leaked (and boxd had no janitor to
    // catch it). Only a killed process leaves a box behind, for the janitor.
    // The destroy never overrides the lap's outcome: a platform outage must
    // not out-throw a MERGED verdict.
    if (machine) await machine.destroy().catch(() => {});
    if (opts.lane && pendingDiscoveries.length > 0) {
      try {
        const filed = await fileDiscoveries(stateDir, cfg.slug, deps.gh, pendingDiscoveries, { alsoSeen: opts.lane.filedThisTick });
        opts.lane.filedThisTick.push(...filed.map((f) => f.title));
        const skipped = pendingDiscoveries.length - filed.length;
        repoReceipt(cfg.slug, stateDir, `discoveries auto-filed ${filed.length} at the end of lap #${n}${skipped > 0 ? ` (${skipped} duplicate${skipped === 1 ? "" : "s"} of open issues or sibling filings skipped)` : ""}${filed.length ? `: ${filed.map((f) => f.title).join("; ").slice(0, 200)}` : ""}`);
      } catch (e) {
        repoReceipt(cfg.slug, stateDir, `discoveries auto-file errored (harvest preserved): ${e instanceof Error ? e.message : e}`);
      }
    }
  }
  return outcome;
}

type Landing =
  | { kind: "merged" }
  | { kind: "verify"; summary: string; findings: string }
  | { kind: "conflict"; files: string[] }
  | { kind: "refused"; error: string };

/** GitHub's PR head follows a force-push with a lag; re-verify must anchor
 *  on the rebased head, never on the pre-rebase one */
async function waitForPrHead(gh: GhApi, pr: number, sha: string, timeoutMs = 90_000): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const head = await gh.prHeadSha(pr).catch(() => null);
    if (head === sha) return true;
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, Number(process.env.PDF_PR_HEAD_POLL_MS ?? 3000)));
  }
}

/**
 * One merge-queue turn (parallel mode). Runs while the lap holds the queue,
 * so main cannot move between the verify that proved the branch and the
 * merge:
 *  - the branch already contains origin/<base>: merge on verify's anchor;
 *  - main moved: rebase in the lap's machine, force-push, wait for GitHub to
 *    see the new head, re-run verify (changed gate, CI, scenarios) on it,
 *    merge on the NEW anchor — no second review: the agent changed nothing;
 *  - the rebase conflicts: abort it and hand the paths back to the lap.
 */
async function landViaQueue(a: {
  cfg: RepoConfig;
  stateDir: string;
  deps: TickDeps;
  n: number;
  pr: number;
  machine: LapMachineLike;
  verified: VerifyOutcome;
  attempt: number;
  lapId: number;
  /** issue prose for verify's visual route hints (the re-verify must capture
   *  the same evidence set as the lap that was reviewed) */
  issueInfo?: { title?: string; body?: string };
  set: (state: MergeQueueState, detail?: string) => void;
}): Promise<Landing> {
  const { cfg, stateDir, deps, n, pr, machine, issueInfo, set } = a;
  const src = sourceDir(stateDir, cfg.slug);
  const base = cfg.default_branch;
  const branch = branchName(n);
  const fetched = await withSourceLock(cfg.slug, () =>
    sh(["git", "fetch", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`, `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { cwd: src, timeoutMs: 300_000 })
  );
  if (fetched.code !== 0) throw new Error(`merge queue: git fetch failed: ${fetched.stderr.trim().slice(0, 200)}`);
  const contains = await withSourceLock(cfg.slug, () =>
    sh(["git", "merge-base", "--is-ancestor", `origin/${base}`, `origin/${branch}`], { cwd: src })
  );
  let anchor: string | null;
  if (contains.code === 0) {
    anchor = a.verified.provenance?.prHead ?? null;
  } else if (contains.code === 1) {
    set("rebasing");
    repoReceipt(cfg.slug, stateDir, `merge queue: ${base} moved since #${n} was verified — rebasing it in the machine`);
    const res = await machine.bash(
      buildMachineEnvFile(cfg, { gates: false, branch, base }) + "\n" + rebaseScriptFor(cfg, branch),
      { timeoutMs: 10 * 60_000 }
    );
    const rebased = /PDFREBASED:([0-9a-f]{7,40})/.exec(res.stdout);
    if (!rebased) {
      if (res.stdout.includes("PDFCONFLICT:")) {
        const files = res.stdout.split("PDFCONFLICT:")[1].split("\n").map((l) => l.trim()).filter(Boolean);
        set("bounced", `rebase conflict: ${files.join(", ").slice(0, 300)}`);
        return { kind: "conflict", files };
      }
      const detail = (res.stderr.trim() || res.stdout.trim()).slice(0, 300);
      if (res.code === 255 || res.code === 125 || isInfraTransportText(detail))
        throw new InfraUnavailableError(`machine unavailable during the merge-queue rebase of #${n}: ${detail}`, "ssh");
      throw new Error(`merge-queue rebase of #${n} failed in the machine (exit ${res.code}): ${detail}`);
    }
    const sha = rebased[1];
    if (!(await waitForPrHead(deps.gh, pr, sha))) {
      set("bounced", "GitHub never showed the rebased head");
      return { kind: "refused", error: `merge refused: PR #${pr} never showed the rebased head ${sha.slice(0, 10)}` };
    }
    set("reverifying");
    const v2 = await runVerify(cfg, deps.gh, { stateDir, issue: n, issueInfo, machine, pr, attempt: a.attempt, lapId: a.lapId });
    if (!v2.pass) {
      const summary = v2.failures.map((f) => `[${f.gate}] ${f.detail}`).join("\n");
      set("bounced", `re-verify failed: ${summary.slice(0, 300)}`);
      return {
        kind: "verify",
        summary,
        findings:
          `Your branch was rebased onto the current origin/${base} (other laps merged first) and the re-verify failed:\n\n` +
          v2.failures.map((f) => `[${f.gate}] ${f.detail}${f.repair ? "\n" + f.repair : ""}`).join("\n\n"),
      };
    }
    anchor = v2.provenance?.prHead ?? null;
    if (anchor !== sha) {
      set("bounced", "head moved during re-verify");
      return { kind: "refused", error: `merge refused: PR #${pr} head moved during re-verify (${sha.slice(0, 10)} -> ${anchor?.slice(0, 10) ?? "unknown"})` };
    }
  } else {
    throw new Error(`merge queue: git merge-base failed (exit ${contains.code}): ${contains.stderr.trim().slice(0, 200)}`);
  }
  // the same TOCTOU guard as the serial merge
  const nowHead = anchor ? await deps.gh.prHeadSha(pr).catch(() => null) : null;
  if (!anchor || nowHead !== anchor) {
    set("bounced", "head moved after verify");
    return {
      kind: "refused",
      error: anchor
        ? `merge refused: PR #${pr} head moved after verify (${anchor.slice(0, 10)} -> ${nowHead?.slice(0, 10) ?? "unknown"})`
        : `merge refused: verify could not read PR #${pr}'s head sha, so there is no anchor to merge against`,
    };
  }
  set("merging");
  await deps.gh.prMerge(pr, cfg.merge.method, cfg.merge.delete_branch, anchor);
  set("merged");
  // the security scan rides every landing path (docs/acceptance.md) — the
  // queue holds its turn through re-verify, so main is fresh here too
  if (cfg.acceptance?.security) {
    try {
      const extra = await runPostMergeExtras(cfg, deps.gh, { stateDir, pr, openMachineFor: (c, log) => openLapMachineFor(c, 0, log, 0, stateDir) });
      if (extra) repoReceipt(cfg.slug, stateDir, `post-merge extras: ${extra}`);
    } catch (e) {
      repoReceipt(cfg.slug, stateDir, `post-merge extras errored (chain unaffected): ${e instanceof Error ? e.message.slice(0, 200) : e}`);
    }
  }
  return { kind: "merged" };
}

/** one lap, single-issue convenience (used by tests and single-lap debugging) */
export async function tickRepo(cfg: RepoConfig, stateDir: string, deps: TickDeps): Promise<string> {
  // expected-secret gate (same rule as the fleet tick's task): a repo that
  // declares product secrets it does not have must not claim or spend an
  // attempt on a product that cannot boot
  const missing = missingSecrets(cfg, stateDir);
  if (missing.length > 0) {
    repoReceipt(
      cfg.slug,
      stateDir,
      `skipping ${cfg.slug}: expected secret${missing.length === 1 ? "" : "s"} ${missing.join(", ")} not set — values go in with: dark-factory secrets ${cfg.slug} --file <local.env>`
    );
    return "idle";
  }
  // revive BEFORE reconcile: past ticks' blocked rows get their fresh budget
  // first; a crash-blocked row from THIS tick's reconcile stays blocked until
  // the next explicit tick (conservative — a crash deserves a human look)
  await autoReviveBlocked(cfg, stateDir, deps.ledger, deps.gh);
  await prepareRepo(cfg, stateDir, deps);
  const claimable = await prioritizeDiscoveries(cfg, await listClaimable(cfg, deps.ledger, deps.gh), deps.ledger, deps.gh);
  if (claimable.length === 0) {
    const lapId = deps.ledger.startLap(cfg.repo, null);
    deps.ledger.endLap(lapId, "idle", "no claimable issue (all claimed, labeled, PR'd, or dependency-blocked)");
    const detail = await listClaimableDetailed(cfg, deps.ledger, deps.gh).catch(() => null);
    const extra = detail && detail.skips.openCount > 0 ? ` — ${describeIntakeSkips(detail.skips)}` : "";
    repoReceipt(cfg.slug, stateDir, `idle: no claimable issue${extra}`);
    return "idle";
  }
  const lease = lanePools(cfg).length > 0 ? await acquireLaneSlot(cfg, stateDir, deps, 0) : null;
  if (lanePools(cfg).length > 0 && !lease) return "no_slot";
  try {
    return await runLap(lease ? configForPool(cfg, lease.pool) : cfg, stateDir, deps, claimable[0], { lease });
  } finally {
    if (lease) releaseSlot(deps.ledger, lease.id);
  }
}

/** the fleet-wide daily spend ceiling (PDF_FLEET_DAILY_ATTEMPTS, 0 = off):
 *  implement runs across every repo since 00:00 UTC. Returns the receipt
 *  reason when reached, null otherwise. */
export function fleetCeilingReached(ledger: Ledger): string | null {
  const cap = Number(process.env.PDF_FLEET_DAILY_ATTEMPTS ?? 0);
  if (!Number.isFinite(cap) || cap <= 0) return null;
  const used = ledger.countStagesAll("implement", new Date().toISOString().slice(0, 10) + "T00:00:00.000Z");
  return used >= cap
    ? `fleet daily attempt ceiling reached: ${used}/${cap} implement attempts today (UTC) across every repo; work resumes after 00:00 UTC (PDF_FLEET_DAILY_ATTEMPTS lifts it)`
    : null;
}

const utcDayStart = () => new Date().toISOString().slice(0, 10) + "T00:00:00.000Z";

/** Per-repo daily spend ceiling (limits.daily_cost_usd, 0 = off), summed
 *  from the ledger's recorded stage cost. Checked before every new lap in a
 *  chain, so a revive/unblock cannot reset it; one lap can overshoot the cap
 *  (the stage budget bounds that) and the NEXT lap is refused until 00:00 UTC. */
export function repoCostCeilingReached(cfg: RepoConfig, ledger: Ledger): string | null {
  const cap = cfg.limits?.daily_cost_usd ?? 0;
  if (!Number.isFinite(cap) || cap <= 0) return null;
  const used = ledger.sumCost(cfg.repo, utcDayStart());
  return used >= cap
    ? `daily cost ceiling reached for ${cfg.slug}: $${used.toFixed(2)}/$${cap.toFixed(2)} recorded today (UTC) — no new lap starts; the chain resumes after 00:00 UTC (limits.daily_cost_usd lifts it)`
    : null;
}

/** Fleet-wide daily spend ceiling (PDF_FLEET_DAILY_COST_USD, 0 = off). */
export function fleetCostCeilingReached(ledger: Ledger): string | null {
  const cap = Number(process.env.PDF_FLEET_DAILY_COST_USD ?? 0);
  if (!Number.isFinite(cap) || cap <= 0) return null;
  const used = ledger.sumCostAll(utcDayStart());
  return used >= cap
    ? `fleet daily cost ceiling reached: $${used.toFixed(2)}/$${cap.toFixed(2)} today (UTC) across every repo; work resumes after 00:00 UTC (PDF_FLEET_DAILY_COST_USD lifts it)`
    : null;
}

/** one lane's slot request with the repo's scheduling settings; null when
 *  the repo paused while waiting or the wait window ran out (parked) */
export async function acquireLaneSlot(cfg: RepoConfig, stateDir: string, deps: TickDeps, lane: number, extraLane = lane > 0): Promise<SlotLease | null> {
  return acquireSlot(
    deps.ledger,
    {
      repo: cfg.repo,
      slug: cfg.slug,
      lane,
      pools: lanePools(cfg),
      priority: cfg.scheduling?.priority ?? "normal",
      extraLane,
    },
    {
      log: (m) => repoReceipt(cfg.slug, stateDir, m),
      isPaused: () => existsSync(join(stateDir, "repos", cfg.slug, "paused")),
    }
  );
}

/**
 * Auto-revive — a lap that burns its attempt budget must not park the issue
 * behind a manual `unblock` (the factory has to heal its own retry ladder).
 * The NEXT tick grants the blocked issue a fresh attempt budget, bounded by
 * two fuses so autonomy never means unbounded spend:
 *  - stagnation: the same failure signature on ${STAGNATION_SAME} consecutive
 *    blocked rounds means the wheel is spinning — the row stays blocked for a
 *    human (deterministic walls like a broken stage setup reproduce
 *    verbatim; evolving review/gate findings don't), and
 *  - a daily cap of AUTO_REVIVE_DAILY_CAP revive rounds per issue.
 * Round bookkeeping lives in repos/<slug>/revives.json (factory-owned state).
 */
const AUTO_REVIVE_DAILY_CAP = 3;
const STAGNATION_SAME = 2;
/** bump when failureSignature's normalization changes: revives.json entries
 *  written by an older signature format must not be compared to new ones. */
const SIGNATURE_VERSION = 2;

/** The stagnation fuse compares a failure's CLASS, not its volatile envelope.
 *  Provider errors carry a per-request id (DeepSeek `request_id`, InstaBox
 *  `req_…`), the odd bare UUID, and timestamps; left in, two byte-identical
 *  failures look different every round and the fuse never trips. Live case:
 *  kvstore #19 / mdrender #11 ran 18 days of `402 Insufficient Balance`
 *  because every request_id minted a fresh signature (Nov 2026).
 *
 *  The id list is deliberately incomplete: strip a pattern when a real fuse
 *  defeat is observed, not speculatively — every strip removes evidence the
 *  next operator may need (`chatcmpl-…` and `trace-id` came from that rule). */
export function failureSignature(lastError: string | null): string {
  return (lastError ?? "unknown failure")
    .replace(/request[_-]?id["']?\s*[:=]\s*["']?[A-Za-z0-9._:-]+/gi, "request_id=<id>")
    .replace(/\btrace[_-]?id["']?\s*[:=]\s*["']?[A-Za-z0-9._:-]+/gi, "trace_id=<id>")
    .replace(/\bchatcmpl-[A-Za-z0-9]+/g, "<chatcmpl>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\breq_[A-Za-z0-9]+/g, "<req>")
    .replace(/\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)?\b/g, "<ts>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
}

export async function autoReviveBlocked(cfg: RepoConfig, stateDir: string, ledger: Ledger, gh?: GhApi): Promise<void> {
  const file = join(stateDir, "repos", cfg.slug, "revives.json");
  let rs: {
    day: string;
    counts: Record<string, number>;
    sigs: Record<string, string[]>;
    epoch?: number;
    summarized?: Record<string, string>;
    sig_version?: number;
  } = {
    day: "", counts: {}, sigs: {},
  };
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    j.counts ??= {};
    j.sigs ??= {};
    rs = j;
  } catch {}
  const day = new Date().toISOString().slice(0, 10);
  if (rs.day !== day) rs = { day, counts: {}, sigs: rs.sigs ?? {}, epoch: rs.epoch, sig_version: rs.sig_version };
  // pre-normalization files hold raw request-id signatures; comparing a
  // normalized sig against them would give a stuck issue one or two extra
  // revives before the fuse catches up. Discard that history once.
  if (rs.sig_version !== SIGNATURE_VERSION) {
    rs.sigs = {};
    rs.sig_version = SIGNATURE_VERSION;
  }

  // LOUD failure summary — once per issue per day, posted where a human
  // lives (the GitHub issue): distinct signatures, the latest verdict uncut,
  // forensics pointers, and infra/verifier/app classification hints. A
  // stall discovered through silence is how a 12-hour debugging saga starts
  // (bi-ai-ui 2026-10-25/26).
  const postSummary = async (issue: number, reason: "stagnation" | "daily-cap", sigs: string[], lastError: string | null, rounds: number) => {
    if (!gh) return;
    if (rs.summarized?.[String(issue)] === day) return;
    rs.summarized ??= {};
    rs.summarized[String(issue)] = day;
    try {
      await gh.issueComment(issue, stuckSummaryComment(cfg, issue, reason, sigs, lastError ?? "", rounds));
    } catch {}
  };

  for (const row of ledger.listIssues(cfg.repo)) {
    if (row.state !== "blocked") continue;
    const sig = failureSignature(row.last_error);
    const sigs = rs.sigs[String(row.issue_number)] ?? [];
    if (sigs.length >= STAGNATION_SAME && sigs.slice(-STAGNATION_SAME).every((s) => s === sig)) {
      repoReceipt(
        cfg.slug,
        stateDir,
        `NOT auto-reviving #${row.issue_number} — same failure signature ${sigs.length + 1} blocked rounds in a row, the wheel is spinning: human review required (${sig.slice(0, 100)})`
      );
      await postSummary(row.issue_number, "stagnation", sigs, row.last_error, rs.counts[String(row.issue_number)] ?? 0);
      continue;
    }
    const used = rs.counts[String(row.issue_number)] ?? 0;
    if (used >= AUTO_REVIVE_DAILY_CAP) {
      repoReceipt(
        cfg.slug,
        stateDir,
        `NOT auto-reviving #${row.issue_number} — auto-revive daily cap (${AUTO_REVIVE_DAILY_CAP}) reached; human review required (last blocker: ${sig.slice(0, 100)})`
      );
      await postSummary(row.issue_number, "daily-cap", sigs, row.last_error, used);
      continue;
    }
    rs.counts[String(row.issue_number)] = used + 1;
    rs.sigs[String(row.issue_number)] = [...sigs, sig].slice(-4);
    ledger.setIssue(cfg.repo, row.issue_number, { state: "in_progress", attempts: 0 });
    // the plan just spent a whole attempt budget without a merge: retire it,
    // so the next lap re-plans with the last findings (findings.md stays)
    // instead of executing the same plan again
    const retired = supersedeIssueFiles(stateDir, cfg.slug, row.issue_number, ["plan.md"]);
    repoReceipt(
      cfg.slug,
      stateDir,
      `AUTO-REVIVE #${row.issue_number} (round ${used + 1}/${AUTO_REVIVE_DAILY_CAP} today) — repair ladder continues with a fresh attempt budget${retired.length ? " and a fresh plan" : ""}; previous blocker: ${sig.slice(0, 110)}`
    );
  }
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(rs, null, 2));
  } catch {}
}

/**
 * Inputs-epoch — a scenario or config write changes the world a blocker was
 * measured against, and the revive fuses (daily cap, stagnation) must not
 * keep punishing an issue whose inputs already changed under it
 * (tic-tac-toe #11, 2026-10-25: the scenario was fixed AFTER the cap was
 * spent; three more identical refusals followed for a world that no longer
 * existed). The bump resets the repo's revive bookkeeping — every blocked
 * issue gets a fresh budget and a clean stagnation history on the next
 * tick, because the past no longer predicts.
 */
export function bumpInputsEpoch(stateDir: string, slug: string): void {
  const file = join(stateDir, "repos", slug, "revives.json");
  let rs: { day?: string; counts?: Record<string, number>; sigs?: Record<string, string[]>; epoch?: number } = {};
  try {
    rs = JSON.parse(readFileSync(file, "utf8"));
  } catch {}
  const epoch = (rs.epoch ?? 0) + 1;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ ...rs, epoch, counts: {}, sigs: {} }, null, 2));
  } catch {}
  receipt(stateDir, `inputs changed (epoch ${epoch}) — revive budget + stagnation history reset; blocked issues revive fresh on the next tick`, slug);
}

/**
 * Hand root-written files back to the factory uid. Containerized stages (the
 * product's compose worker, fallback images) run as root and write into the
 * bind-mounted worktree — and, through git's shared object database, into the
 * source repo's .git. Host-side git (factory user) then EACCESes on cleanup
 * and even on `git fetch`. The factory has docker access but no sudo, so the
 * chown runs through a throwaway root container (same pattern as the .pi
 * sweep before stages).
 */
/** Chown target: the invoking user — the factory user (1001) in production,
 * whoever runs the tests elsewhere. A hardcoded 1001 left test trees owned by
 * factory after the docker-root chown, and the test runner (ubuntu) then
 * EACCESed on its own cleanup. */
const chownTarget = () => {
  const uid = typeof process.getuid === "function" ? process.getuid() : 1001;
  const gid = typeof process.getgid === "function" ? process.getgid() : 1001;
  return `${uid}:${gid}`;
};

export async function chownBack(stateDir: string, cfg: RepoConfig, extraDirs: string[] = []): Promise<void> {
  const dirs = [sourceDirOf(stateDir, cfg.slug), ...extraDirs];
  for (const d of dirs) {
    await sh(["docker", "run", "--rm", "-v", `${d}:/fix`, "alpine", "chown", "-R", chownTarget(), "/fix"], {
      timeoutMs: 600000,
    }).catch(() => {});
  }
}

export function discoverConfigs(stateDir: string, slug?: string): RepoConfig[] {
  const reposDir = join(stateDir, "repos");
  let entries: string[] = [];
  try {
    entries = readdirSync(reposDir);
  } catch {
    throw new Error(`no repos configured — nothing at ${reposDir}. Run: foreman onboard <owner/name>`);
  }
  if (slug) return [loadRepoConfig(join(reposDir, slug, "config.json"))];
  // one unreadable config costs only its own repo: this used to throw out of
  // the fleet tick, so a single bad file stopped every repo until someone
  // fixed it by hand. The skip is receipted every tick until it is fixed.
  const cfgs: RepoConfig[] = [];
  for (const e of entries) {
    if (e === "source") continue;
    try {
      if (!statSync(join(reposDir, e)).isDirectory()) continue; // stray file, not a repo
      cfgs.push(loadRepoConfig(join(reposDir, e, "config.json")));
    } catch (err: any) {
      repoReceipt(e, stateDir, `skipping ${e}: its config.json does not load — ${String(err?.message ?? err).slice(0, 300)} (fix the file; the rest of the fleet runs)`);
    }
  }
  return cfgs.sort((a, b) => a.slug.localeCompare(b.slug));
}

/**
 * Every claimable issue of every repo becomes a lap; they run in parallel.
 * Limit 0 (the default) means unlimited — the host's own resources are the
 * only quota. Pass --concurrency N (or PI_FACTORY_CONCURRENCY) to cap it.
 */
export async function runWithConcurrency<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (limit <= 0) {
    await Promise.all(items.map(fn));
    return;
  }
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = idx++;
      if (i >= items.length) return;
      await fn(items[i]);
    }
  });
  await Promise.all(workers);
}

export interface BeginTick {
  started: boolean;
  reason?: string;
  run: Promise<void>;
}

/**
 * Lock-first tick entry: acquisition is SYNCHRONOUS, so the factoryd route
 * can answer honestly instead of "dispatched" for a tick the pidfile then
 * skips (observed 2026-10-24: seven laptop ticks answered queued while the
 * log said "tick skipped"). A slug-scoped tick takes ONLY that repo's lock —
 * a neighbor repo's revive churn cannot starve it; a full tick keeps the
 * global pidfile and skips repos another tick is already working.
 */
export function beginTick(opts: { stateDir: string; repoSlug?: string; concurrency?: number }): BeginTick {
  mkdirSync(opts.stateDir, { recursive: true });
  const scoped = !!opts.repoSlug;
  const acquired = scoped
    ? acquireRepoLock(opts.stateDir, opts.repoSlug!)
    : acquireTickLock(opts.stateDir);
  if (!acquired) {
    const reason = scoped
      ? `a tick for ${opts.repoSlug} is already live (per-repo pidfile)`
      : "another tick is live (pidfile)";
    return { started: false, reason, run: Promise.resolve() };
  }
  const release = () =>
    scoped ? releaseRepoLock(opts.stateDir, opts.repoSlug!) : releaseTickLock(opts.stateDir);
  const run = (async () => {
    try {
      await tickBody(opts, scoped);
    } catch (e: any) {
      // body errors (a bogus slug's ENOENT, a crashed prepare) must receipt,
      // not escape as unhandled rejections into the CLI or the daemon
      repoReceipt(opts.repoSlug, opts.stateDir, `tick crashed${opts.repoSlug ? ` (${opts.repoSlug})` : ""}: ${e.message?.slice(0, 300)}`);
    } finally {
      release();
    }
  })();
  return { started: true, run };
}

export async function runTick(opts: { stateDir: string; repoSlug?: string; concurrency?: number }) {
  const b = beginTick(opts);
  if (!b.started) {
    repoReceipt(opts.repoSlug, opts.stateDir, `tick skipped${opts.repoSlug ? ` (${opts.repoSlug})` : ""}: ${b.reason}`);
    return;
  }
  await b.run;
}

/** The chained-lap engine both the fleet tick and scoped ticks run: a merge
 *  (or block/idle) re-intakes immediately, so one tick drains the dependency
 *  chain instead of doling out one issue per manual tick. Strictly ordered
 *  one-lap-at-a-time still holds inside a repo (that ordering is what keeps
 *  main conflict-free), and MAX_LAPS + the chain budget bound a pathological
 *  loop — the chain continues next tick. */
export async function runChain(cfg: RepoConfig, stateDir: string, deps: TickDeps, claimable: IssueLite[]): Promise<void> {
  const MAX_LAPS_PER_TICK_PER_REPO = 6;
  // Per-repo chain budget: once the window is spent the chain hands remaining
  // work to the next tick (the in-flight lap always completes). Load-bearing
  // because the timer's re-arm waits for the whole service to deactivate — a
  // deep queue used to stretch one tick for an hour+, and every other repo's
  // fresh intake waited it out.
  const CHAIN_BUDGET_MS = +(process.env.PDF_CHAIN_BUDGET_MS ?? 12 * 60_000);
  const chainStart = Date.now();
  let laps = 0;
  let issue = claimable[0];
  let lastFinished: number | null = null;
  let endedQuietly = false; // a break path that already receipted its own reason
  repoReceipt(cfg.slug, stateDir, `queued: ${cfg.slug} #${issue.number} (${claimable.length - 1} claimable behind it)`);
  let revivedInTick = false;
  const retryNextTick = new Set<number>();
  const REVIVE_COOLDOWN_MS = +(process.env.PDF_REVIVE_COOLDOWN_MS ?? 10 * 60_000);
  while (issue && laps < MAX_LAPS_PER_TICK_PER_REPO && Date.now() - chainStart < CHAIN_BUDGET_MS) {
    // mid-chain pause: the in-flight lap finished; nothing NEW after
    // this point (kintsugi 2026-10-26: a pause receipt landed and the
    // already-running task still chained two more laps into the wall)
    if (existsSync(join(stateDir, "repos", cfg.slug, "paused"))) {
      repoReceipt(cfg.slug, stateDir, `paused mid-chain — stopping before #${issue.number} (unpause to resume; the timer picks the chain up)`);
      endedQuietly = true;
      break;
    }
    // a secret deleted (or a declared name added) mid-chain stops before the
    // next claim — same rule as the pause above, same attempt-budget logic
    const missingNow = missingSecrets(cfg, stateDir);
    if (missingNow.length > 0) {
      repoReceipt(
        cfg.slug,
        stateDir,
        `expected secret${missingNow.length === 1 ? "" : "s"} ${missingNow.join(", ")} unset — stopping before #${issue.number} (values go in with: dark-factory secrets ${cfg.slug} --file <local.env>)`
      );
      endedQuietly = true;
      break;
    }
    // mid-tick config reload: a chained tick holds configs in memory
    // for HOURS — a config write (snapshot swap, model change) must
    // reach the NEXT lap, not the next tick. Mutate in place so every
    // closure holding cfg (callStage, machine creation) sees it.
    // (kintsugi 2026-10-26: the factory-base→r2 repoint was invisible
    // to the running tick; its laps kept resolving the deleted
    // snapshot name and burned attempt budgets for 20 minutes)
    try {
      Object.assign(cfg, loadRepoConfig(join(stateDir, "repos", cfg.slug, "config.json")));
    } catch {}
    // daily spend ceiling, read after the reload so a raised limit applies
    // at once. It counts the ledger's implement runs since 00:00 UTC, so a
    // revive, an unblock or an infra deferral (all of which reset the
    // attempt budget) cannot reset it.
    const ceiling = cfg.limits?.daily_attempts ?? 0;
    if (ceiling > 0) {
      const usedToday = deps.ledger.countStages(cfg.repo, "implement", new Date().toISOString().slice(0, 10) + "T00:00:00.000Z");
      if (usedToday >= ceiling) {
        repoReceipt(cfg.slug, stateDir, `daily attempt ceiling reached for ${cfg.slug}: ${usedToday}/${ceiling} implement attempts today (UTC) — stopping before #${issue.number}; the chain resumes after 00:00 UTC (limits.daily_attempts lifts it)`);
        endedQuietly = true;
        break;
      }
    }
    const fleet = fleetCeilingReached(deps.ledger);
    if (fleet) {
      repoReceipt(cfg.slug, stateDir, `${fleet} — stopping ${cfg.slug} before #${issue.number}`);
      endedQuietly = true;
      break;
    }
    const cost = repoCostCeilingReached(cfg, deps.ledger);
    if (cost) {
      repoReceipt(cfg.slug, stateDir, `${cost} — stopping ${cfg.slug} before #${issue.number}`);
      endedQuietly = true;
      break;
    }
    const fleetCost = fleetCostCeilingReached(deps.ledger);
    if (fleetCost) {
      repoReceipt(cfg.slug, stateDir, `${fleetCost} — stopping ${cfg.slug} before #${issue.number}`);
      endedQuietly = true;
      break;
    }
    // chained laps re-sync main first: prepareRepo's fetch + hard reset runs
    // once per tick, so laps 2..N used to plan in a checkout missing the
    // merges made earlier in the SAME chain — exactly the dependent issues a
    // chain unblocks (and machine mode's host-side gates diffed against that
    // stale origin/main). A failed refresh stops the chain instead of
    // planning on stale code; the next tick resumes it.
    if (laps > 0) {
      try {
        await withSourceLock(cfg.slug, () => ensureSource(stateDir, cfg));
      } catch (e: any) {
        repoReceipt(cfg.slug, stateDir, `could not refresh the source checkout before #${issue.number}: ${e.message?.slice(0, 200)} — stopping ${cfg.slug}'s chain; the next tick resumes it`);
        endedQuietly = true;
        break;
      }
    }
    // machine modes lease a slot BEFORE the claim (src/allocator.ts): a lap
    // waiting for a box holds no in_progress row. No grant (paused while
    // waiting, or the wait window spent and the request parked) ends the
    // chain; the next tick adopts the parked request with its age intact.
    let lease: SlotLease | null = null;
    if (lanePools(cfg).length > 0) {
      lease = await acquireLaneSlot(cfg, stateDir, deps, 0);
      if (!lease) {
        endedQuietly = true;
        break;
      }
      if (lease.waitedMs > 60_000) {
        // the wait may have outlived the pick (a human closed it, a label
        // landed): pick again now that a box is ours
        const fresh = (await listClaimable(cfg, deps.ledger, deps.gh).catch(() => [] as IssueLite[])).filter((i) => !retryNextTick.has(i.number));
        const repick = (await prioritizeDiscoveries(cfg, fresh, deps.ledger, deps.gh).catch(() => fresh))[0];
        if (!repick) {
          releaseSlot(deps.ledger, lease.id, "nothing claimable after the wait");
          endedQuietly = true;
          break;
        }
        issue = repick;
      }
    }
    laps++;
    let lapOutcome: string | null = null;
    try {
      lapOutcome = await runLap(lease ? configForPool(cfg, lease.pool) : cfg, stateDir, deps, issue, { lease });
    } catch (e: any) {
      // infra failure (git/gh/network) — receipt and move on; the
      // in_progress row is reconciled next tick, never lost
      repoReceipt(cfg.slug, stateDir, `lap #${issue.number} error on ${cfg.slug}: ${e.message?.slice(0, 300)}`);
    } finally {
      // runLap destroyed its machine in its own finally: the slot is free
      if (lease) releaseSlot(deps.ledger, lease.id);
    }
    // an issue whose lap errored waits for the next tick: re-picking it at
    // once (it is still the oldest claimable) spent up to all its attempts
    // inside one GitHub or network outage, each after a full implement stage
    if (lapOutcome === null || lapOutcome === "error") retryNextTick.add(issue.number);
    if (lapOutcome === "billing_hold") {
      // the repo just paused itself; its receipt already says why
      endedQuietly = true;
      break;
    }
    if (lapOutcome === "infra_deferred") {
      // the platform is down — a chained lap would queue-wait inside
      // the same dead window. Defer the WHOLE repo chain to the next
      // tick (15 min of natural backoff; attempts were preserved).
      repoReceipt(cfg.slug, stateDir, `platform unavailable — deferring the rest of ${cfg.slug}'s chain to the next tick`);
      endedQuietly = true;
      break;
    }
    // fresh dependsCache per intake: issues closed by the merge just
    // completed unblock their dependent here
    const finished = issue.number;
    lastFinished = finished;
    const claimableNow = async () =>
      (await listClaimable(cfg, deps.ledger, deps.gh).catch(() => [] as IssueLite[])).filter((i) => !retryNextTick.has(i.number));
    let next = await claimableNow();
    if (next.length === 0 && retryNextTick.size > 0) {
      // nothing is stalled: what is left errored this tick and waits for the
      // next one by design, so the revive cooldown below would only idle
      repoReceipt(cfg.slug, stateDir, `#${[...retryNextTick].join(" #")} errored this tick — the next tick retries; nothing else is claimable on ${cfg.slug}`);
      endedQuietly = true;
      break;
    }
    if (next.length === 0 && !revivedInTick) {
      // the chain just stalled (likely: this lap burned its attempts
      // and blocked). A blocked row only ever revives on a tick — and
      // with no timer armed that means sitting idle until a human
      // arrives. Pace ONE in-tick revive instead: cool down, retry the
      // revive (the daily cap and stagnation breaker still bind), and
      // re-intake once. Bounded: at most one cooldown per repo/tick.
      revivedInTick = true;
      repoReceipt(cfg.slug, stateDir, `chain stalled after #${finished} — cooling ${REVIVE_COOLDOWN_MS / 60_000} min before one in-tick revive attempt (fuses: daily cap, stagnation)`);
      await new Promise((r) => setTimeout(r, REVIVE_COOLDOWN_MS));
      await autoReviveBlocked(cfg, stateDir, deps.ledger, deps.gh);
      next = await claimableNow();
    }
    issue = (await prioritizeDiscoveries(cfg, next, deps.ledger, deps.gh).catch(() => next))[0];
    if (issue && laps < MAX_LAPS_PER_TICK_PER_REPO && Date.now() - chainStart < CHAIN_BUDGET_MS) {
      repoReceipt(cfg.slug, stateDir, `queued: ${cfg.slug} #${issue.number} (${next.length - 1} behind it) — chained after #${finished}`);
    }
  }
  const budgetSpent = Date.now() - chainStart >= CHAIN_BUDGET_MS;
  if (laps >= MAX_LAPS_PER_TICK_PER_REPO || budgetSpent) {
    const remaining = await prioritizeDiscoveries(
      cfg,
      await listClaimable(cfg, deps.ledger, deps.gh).catch(() => []),
      deps.ledger,
      deps.gh
    ).catch(() => []);
    if (remaining.length > 0) {
      const why =
        laps >= MAX_LAPS_PER_TICK_PER_REPO
          ? `lap cap (${MAX_LAPS_PER_TICK_PER_REPO}) reached`
          : `chain budget (${Math.round(CHAIN_BUDGET_MS / 60_000)} min) spent`;
      repoReceipt(cfg.slug, stateDir, `${why} for ${cfg.slug} this tick — remaining work (from #${remaining[0].number}) resumes on the next tick`);
    }
  } else if (laps > 0 && !endedQuietly) {
    // the chain drained its intake — never let that be silent: name the
    // open-but-unclaimable backlog, or a starved repo is indistinguishable
    // from a finished one (cluckstorm 2026-11-06: fresh issues sat unread
    // for an hour behind exactly this silence)
    const detail = await listClaimableDetailed(cfg, deps.ledger, deps.gh).catch(() => null);
    if (detail && detail.skips.openCount > 0) {
      repoReceipt(cfg.slug, stateDir, `idle after #${lastFinished}: ${detail.skips.openCount} open, none claimable — ${describeIntakeSkips(detail.skips)}`);
    }
  }
}

async function tickBody(opts: { stateDir: string; repoSlug?: string; concurrency?: number }, scoped: boolean) {
  const ledger = new Ledger(join(opts.stateDir, "factory.db"));
  try {
    const tasks: (() => Promise<void>)[] = [];
    for (const cfg of discoverConfigs(opts.stateDir, opts.repoSlug)) {
      // per-repo lock taken inside the task, released when THIS repo's work
      // ends: a full tick that chains one repo for hours must not lock out
      // manual slug ticks for every OTHER repo until the whole tick exits
      // (magpie starved behind tic-tac-toe's chain exactly that way,
      // 2026-10-24). A scoped tick already holds its one repo's lock from
      // beginTick — its single task never re-acquires.
      tasks.push(async () => {
        // paused lane: the operator pulled this repo off the wheel (a
        // crash-looping repo used to eat every tick while its neighbors
        // waited — magpie postmortem 2026-10-25, incident 21). An
        // in-flight lap finishes; pause only stops NEW work.
        if (existsSync(join(opts.stateDir, "repos", cfg.slug, "paused"))) {
          // the marker holds the pause time and, for an automatic pause (a
          // billing hold), its reason: repeat it every tick until a human acts
          let why = "";
          try {
            why = readFileSync(join(opts.stateDir, "repos", cfg.slug, "paused"), "utf8").trim().replace(/^\S+\s*/, "");
          } catch {}
          repoReceipt(cfg.slug, opts.stateDir, `skipping ${cfg.slug}: paused${why ? ` — ${why.slice(0, 300)}` : ""} (unpause to resume)`);
          return;
        }
        // expected-secret gate: a repo that declares product secrets it does
        // not have would burn attempts on a product that cannot boot. Skip
        // NOW (no claim, no attempt, no machine) and name the exact fix.
        const missing = missingSecrets(cfg, opts.stateDir);
        if (missing.length > 0) {
          repoReceipt(
            cfg.slug,
            opts.stateDir,
            `skipping ${cfg.slug}: expected secret${missing.length === 1 ? "" : "s"} ${missing.join(", ")} not set — values go in with: dark-factory secrets ${cfg.slug} --file <local.env>`
          );
          return;
        }
        if (!scoped && !acquireRepoLock(opts.stateDir, cfg.slug)) {
          repoReceipt(cfg.slug, opts.stateDir, `skipping ${cfg.slug}: another tick is working it (per-repo pidfile)`);
          return;
        }
        try {
          const deps: TickDeps = { ledger, gh: new Gh(cfg.repo), callStage: makeCallStage(cfg, opts.stateDir) };
          // revive before prepareRepo/reconcile — see tickRepo's ordering note
          await autoReviveBlocked(cfg, opts.stateDir, deps.ledger, deps.gh);
          await prepareRepo(cfg, opts.stateDir, deps);
          const claimable = await prioritizeDiscoveries(cfg, await listClaimable(cfg, deps.ledger, deps.gh), deps.ledger, deps.gh);
          // Chained laps: a merge (or block/idle) re-intakes immediately, so one
          // tick drains the dependency chain instead of doling out one issue per
          // manual tick. Strictly ordered one-lap-at-a-time still holds inside a
          // repo (that ordering is what keeps main conflict-free), and
          // MAX_LAPS bounds a pathological loop — the chain continues next tick.
          if (claimable.length === 0) {
            await maybeDrainAcceptance(cfg, opts.stateDir, {
              gh: deps.gh,
              ledger: deps.ledger,
              callStage: deps.callStage,
              openMachineFor: (c, log) => openLapMachineFor(c, 0, log, 0, opts.stateDir),
            });
            return;
          }
          // parallel mode (machine modes only, config-validated): lanes run
          // independent issues at once and land through the merge queue
          if (cfg.scheduling?.parallel && isMachineMode(cfg.env.mode)) {
            await runParallel(cfg, opts.stateDir, deps);
          } else {
            await runChain(cfg, opts.stateDir, deps, claimable);
          }
          // the chain/lanes drained their intake this tick — the end-of-
          // project gate runs here too (it re-checks drain-ness itself)
          await maybeDrainAcceptance(cfg, opts.stateDir, {
            gh: deps.gh,
            ledger: deps.ledger,
            callStage: deps.callStage,
            openMachineFor: (c, log) => openLapMachineFor(c, 0, log, 0, opts.stateDir),
          });
        } catch (e: any) {
          repoReceipt(cfg.slug, opts.stateDir, `tick error on ${cfg.slug}: ${e.message?.slice(0, 300)}`);
        } finally {
          if (!scoped) releaseRepoLock(opts.stateDir, cfg.slug);
        }
      });
    }
    const limit = opts.concurrency ?? 0;
    receipt(opts.stateDir, `dispatching ${tasks.length} lap(s), concurrency=${limit > 0 ? limit : "unlimited"}`);
    await runWithConcurrency(tasks, limit, (t) => t());
    // instabox janitor at the tick's tail: machines are per-lap disposables,
    // but crashed laps park them (and the platform list has shown phantom
    // "running" records after deletes) — reap anything whose issue has no
    // in_progress ledger row, so quota never silently fills with orphans.
    // Full ticks only: the daemon scheduler starts a scoped tick per repo
    // every pass and runs the janitor once itself, so scoped tails would
    // list the platforms' machines ~30 times per pass.
    if (!scoped) {
      try {
        await reapOrphanMachines(opts.stateDir, ledger, (m) => receipt(opts.stateDir, m));
      } catch {}
    }
  } finally {
    // per-repo locks are released per task; a scoped tick's single lock by
    // beginTick's own finally — nothing left to release at whole-tick level
  }
}
