/**
 * The ops core — every factory mutation and read, shared by the foreman CLI
 * (local) and factoryd (remote HTTP). Functions return data; the surfaces
 * decide how to print it.
 */
import { isDuplicateTitle } from "./dedupe";
import { readAcceptanceState, writeAcceptanceState, prdPath } from "./acceptance-state";
import { fileFactoryIssues } from "./fileissues";
import { poolStatus, type PoolStatus, type SlotRequestRow } from "./allocator";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync as mvSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRepoConfig, parseModelString, parseRepoConfig, resolveModels } from "./config";
import { buildStageCmd } from "./env";
import { Gh, repoDefaultBranch, type GhApi } from "./gh";
import { deleteRemoteBranch, ensureSource, removeWorktree, supersedeIssueFiles } from "./gitws";
import { InstaBox, InstaBoxError, MACHINE_NAME_RE, sanitizeMachinePart } from "./instabox";
import { bootstrapScriptFor, buildMachineEnvFile, escapeSh, machineBash } from "./machine";
import { boxdClientFromEnv, boxdBash, raceDeadline, BOXD_DEFAULT_SNAPSHOT } from "./machine-boxd";
import { daytonaClientFromEnv, daytonaBash } from "./machine-daytona";
import { e2bFromEnv } from "./machine-e2b";
import { instavmClientFromEnv } from "./machine-instavm";
import { dockerCloudBash, dockerCloudFromEnv, dockerCloudNetworkPolicies, withNetworkPolicies } from "./machine-docker-cloud";
import { Template as E2bTemplate } from "e2b";
import { Ledger, type MergeQueueRow } from "./ledger";
import { portBusy, resolveScenarioPort, runScenario, runScenarioInMachine } from "./scenario";
import { acquireRepoLock, releaseRepoLock, RepoBusyError } from "./lock";
import { loadScenario, type ScenarioResult } from "./scenario";
import { buildSlicerPrompt, filterNew, graphProblems, parseSlicerOutput } from "./slicer";
import { DISCOVERY_LABEL, MINOR_LABEL } from "./stages/intake";
import { readBases, resolveSnapshotName } from "./sharedbase";
import { receipt } from "./receipts";
import { sh } from "./sh";
import { bumpInputsEpoch, makeCallStage, openLapMachineFor } from "./tick"; // function-body use only — ops↔tick is a live-binding cycle
import { browserBakeScript, hostToolsScript } from "./browserbake";
import { resolveRepoBakeNames } from "./basebake";
import { runSecurityScan } from "./security";
import { runPrdAcceptance } from "./stages/acceptance";
import { agentEnv } from "./agentenv";
import { patchRepoSecrets, readDeclaredRepoSecrets, secretsStatus, writeRepoSecrets, type SecretsPatch } from "./secrets";
import { modelsJsonPath } from "./models-admin";
import { isMachineMode, type RepoConfig } from "./types";

// the model-admin write verbs live in models-admin.ts; re-exported here so the
// daemon and CLI keep one import surface for ops
export { ModelAdminError, modelsOverview as opsModels, opsModelDelete, opsModelDetect, opsModelSmoke, opsModelUpsert } from "./models-admin";

const repoCfgDir = (stateDir: string, slug: string) => join(stateDir, "repos", slug);
const wtRoot = (stateDir: string, slug: string) => join(stateDir, "worktrees", slug);

/** A repo slug is a GitHub repo name, and it becomes a path segment under
 *  state/repos — so anything else ("..", "a/b", a NUL) is refused at the
 *  boundary: an encoded %2F in an API path once decoded to "../../x" and
 *  read a config.json from outside state/repos. */
export const SAFE_SLUG = /^(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;

// ── reads ────────────────────────────────────────────────────────────────────

export interface OpsStatus {
  version: string;
  repos: {
    slug: string;
    repo: string;
    chain: number;
    in_flight: number;
    /** PRD-delivery acceptance summary (docs/acceptance.md) */
    acceptance: {
      prd_stored: boolean;
      gen: number;
      last?: import("./acceptance-state").AcceptanceLast;
      last_security?: import("./acceptance-state").AcceptanceLast;
    };
    /** per-repo product secrets readiness (state/repos/<slug>/secrets.env):
     *  declared names only — status never carries values (src/secrets.ts) */
    secrets: { path: string; expected: string[]; set: string[]; missing: string[] };
  }[];
  issues: ReturnType<Ledger["listIssues"]>;
  laps: ReturnType<Ledger["recentLaps"]>;
  stages: ReturnType<Ledger["recentStages"]>;
  worktrees: string[];
  /** machine-slot pools (src/allocator.ts) and every open lease/request */
  pools: PoolStatus[];
  slots: SlotRequestRow[];
  /** parallel-mode landing queue: every turn, newest last (docs/parallel-mode.md).
   *  Open states are waiting/rebasing/reverifying/merging; merged/bounced are
   *  terminal. The dashboard reads the same table. */
  merge_queue: MergeQueueRow[];
}

export async function opsStatus(stateDir: string, slug?: string): Promise<OpsStatus> {
  const reposDir = join(stateDir, "repos");
  const repoList: OpsStatus["repos"] = [];
  let repoForStages: string | undefined;
  if (existsSync(reposDir)) {
    // every repo's chain count probes LIVE GitHub (issues, PRs, depends) —
    // done serially that is seconds of gh subprocess round-trips per repo,
    // and the status route once stalled past every proxy's patience while
    // four repos queued up (laptop saw 502s, 2026-10-24). Parallel with a
    // cap: a repo whose GitHub probe outruns 5s reports chain -1 instead of
    // hanging the whole status read.
    const probe = async (entry: string): Promise<OpsStatus["repos"][number] | null> => {
      const cfgPath = join(reposDir, entry, "config.json");
      if (!existsSync(cfgPath)) return null;
      try {
        const cfg = loadRepoConfig(cfgPath);
        if (slug && cfg.slug !== slug) return null;
        if (slug) repoForStages = cfg.repo; // stage rows are keyed by repo (owner/name), not slug
        const ledger = new Ledger(join(stateDir, "factory.db"));
        const claimable = (await import("./stages/intake")).listClaimable(cfg, ledger, new Gh(cfg.repo));
        const chain = await Promise.race([
          claimable.then((r) => r.length),
          new Promise<number>((resolve) => setTimeout(() => resolve(-1), 5000)),
        ]);
        const inFlight = ledger
          .listIssues(cfg.repo)
          .filter((r) => r.state === "in_progress").length;
        const acceptance = readAcceptanceState(stateDir, cfg.slug);
        return {
          slug: cfg.slug,
          repo: cfg.repo,
          chain,
          in_flight: inFlight,
          acceptance: {
            prd_stored: existsSync(prdPath(stateDir, cfg.slug)),
            gen: acceptance.gen,
            last: acceptance.last,
            last_security: acceptance.last_security,
          },
          secrets: secretsStatus(cfg, stateDir),
        };
      } catch (e: any) {
        // a failed LIVE probe (gh unreachable, bad config field) must not
        // erase the readiness view: secrets are pure local state, so
        // recompute them from the config when it still loads
        let secrets = { path: "", expected: [] as string[], set: [] as string[], missing: [] as string[] };
        try {
          secrets = secretsStatus(loadRepoConfig(cfgPath), stateDir);
        } catch {}
        return {
          slug: entry,
          repo: `unloadable: ${e.message?.slice(0, 80)}`,
          chain: 0,
          in_flight: 0,
          acceptance: { prd_stored: false, gen: 0 },
          secrets,
        };
      }
    };
    const rows = await Promise.all(readdirSync(reposDir).filter((e) => e !== "source").map(probe));
    repoList.push(...rows.filter((r): r is OpsStatus["repos"][number] => r !== null));
  }
  const ledger = new Ledger(join(stateDir, "factory.db"));
  const worktrees: string[] = [];
  if (existsSync(join(stateDir, "worktrees"))) {
    for (const slug2 of readdirSync(join(stateDir, "worktrees"))) {
      for (const wt of readdirSync(join(stateDir, "worktrees", slug2))) worktrees.push(`${slug2}/${wt}`);
    }
  }
  return {
    version: "0.1.0",
    repos: repoList,
    // --repo <slug> scopes ledger rows too — status --repo used to dump every
    // repo's issues and the operator grep'd manually every time (tic-tac-toe
    // postmortem 2026-10-25, P1-15a). Unknown slug → empty list, not all
    // (listIssues("") would be falsy and mean "no filter" — hence the ternary).
    issues: slug ? (repoForStages ? ledger.listIssues(repoForStages) : []) : ledger.listIssues(),
    laps: ledger.recentLaps(slug, 10),
    stages: ledger.recentStages(repoForStages, 15),
    worktrees,
    pools: poolStatus(ledger),
    slots: (ledger.db
      .query("SELECT * FROM slot_requests WHERE state IN ('waiting', 'granted', 'parked') ORDER BY id")
      .all() as SlotRequestRow[]).filter((r) => !repoForStages || r.repo === repoForStages),
    // parallel-mode landing queue: every open turn, plus the recent window for
    // context. The table is append-only; the dashboard keeps the full history,
    // status must never hide a turn that is still waiting to land.
    merge_queue: (
      slug
        ? repoForStages
          ? (ledger.db
              .query(
                "SELECT * FROM merge_queue WHERE repo = ? AND (state NOT IN ('merged','bounced') OR id IN (SELECT id FROM merge_queue WHERE repo = ? ORDER BY id DESC LIMIT 100)) ORDER BY id"
              )
              .all(repoForStages, repoForStages) as MergeQueueRow[])
          : []
        : (ledger.db
            .query(
              "SELECT * FROM merge_queue WHERE state NOT IN ('merged','bounced') OR id IN (SELECT id FROM merge_queue ORDER BY id DESC LIMIT 100) ORDER BY id"
            )
            .all() as MergeQueueRow[])
    ),
  };
}

export function opsLogs(stateDir: string, opts: { slug?: string; tail?: number } = {}) {
  const path = join(stateDir, "laps.log");
  if (!existsSync(path)) return { lines: [], note: "no laps.log yet" };
  const all = readFileSync(path, "utf8").split("\n").filter(Boolean);
  // Lines are `[iso] [slug] msg` — every tick.ts receipt stamps the repo
  // slug, so `logs --repo <slug>` sees exactly that repo's laps with no
  // multi-tenant flood. Pre-tagging history (before 2026-10-25) falls back
  // to a loose substring match — the best an untagged line can do.
  const lines = opts.slug
    ? all.filter((l) => {
        const tag = /^\[[^\]]+\] \[([^\]]+)\]/.exec(l);
        if (tag) return tag[1] === opts.slug;
        return l.includes(opts.slug!);
      })
    : all;
  return { lines: lines.slice(-(opts.tail ?? 100)) };
}

// ── mutations ────────────────────────────────────────────────────────────────

/** Reserve a free port pair for a new repo: config inventory + docker
 *  publishes + factory services + live bind test, over a wide candidate
 *  range. The OS ephemeral range (typically 32768-60999) is excluded —
 *  outbound connections transiently grab ports there. */
async function pickPorts(stateDir: string): Promise<number[]> {
  const reserved = new Set<number>([8077, 8099, 9000]); // factory's own services
  const reposDir = join(stateDir, "repos");
  if (existsSync(reposDir)) {
    for (const entry of readdirSync(reposDir)) {
      const cfgPath = join(reposDir, entry, "config.json");
      if (!existsSync(cfgPath)) continue;
      try {
        loadRepoConfig(cfgPath).scenario.ports.forEach((p) => reserved.add(p));
      } catch {}
    }
  }
  // host ports already published by running containers (any scheme)
  const dockerPorts = await sh(["bash", "-c", `docker ps --format '{{.Ports}}' 2>/dev/null || true`], { timeoutMs: 15000 });
  const pubRe = /(?:[\d.]+|\[[0-9a-f:]+\]):(\d+)->/g;
  for (const m of (dockerPorts.stdout ?? "").matchAll(pubRe)) {
    const n = Number(m[1]);
    if (Number.isInteger(n)) reserved.add(n);
  }
  const pools: [number, number][] = [[8100, 8999], [9001, 32767]];
  const ports: number[] = [];
  outer: for (const [lo, hi] of pools) {
    for (let p = lo; p <= hi; p += 2) {
      if (ports.length >= 2) break outer;
      if (reserved.has(p) || reserved.has(p + 1)) continue;
      if (await portBusy(p) || await portBusy(p + 1)) { reserved.add(p); reserved.add(p + 1); continue; }
      ports.push(p, p + 1);
    }
  }
  if (ports.length < 2) throw new Error("no free port pair in 8100-32767 (excl. ephemeral, docker publishes and reserved pairs)");
  return ports;
}

export async function opsOnboard(
  stateDir: string,
  target: string
): Promise<
  | { already: true; slug: string; config_path: string }
  | { already: false; slug: string; repo: string; default_branch: string; ports: number[]; config_written: string[]; next_steps: string[] }
> {
  if (!/^[^/\s]+\/[^/\s]+$/.test(target)) throw new Error(`expected owner/name, got "${target}"`);
  const slug = target.split("/")[1];
  if (!SAFE_SLUG.test(slug)) throw new Error(`bad repo name "${slug}": expected a GitHub repo name (letters, digits, ".", "_", "-")`);
  if (existsSync(join(repoCfgDir(stateDir, slug), "config.json"))) {
    return { already: true, slug, config_path: join(repoCfgDir(stateDir, slug), "config.json") };
  }
  const branch = await repoDefaultBranch(target);
  const ports = await pickPorts(stateDir);
  const cfg = {
    _readme:
      "pi-dark-factory repo config. models.default applies to every stage until overridden; stage keys: plan, implement, review. fallback entries are 'provider/model[:thinking]' strings tried in order on provider errors (timeouts are NOT retried on another model). required_checks: names of GitHub checks that must pass before merge; [\"*\"] (the onboard default) autodetects — every check the PR reports must pass, and a repo that has ACTIVE workflows but reports none within merge.ci_grace_seconds (default 600) fails the lap instead of merging; a repo with no active workflows is ungated (disabled workflows never produce a check-run); an empty list disables the CI gate. scenario.ports are RESERVED across all repos. trusted_authors: GitHub logins (besides the repo owner and the factory's own gh account, always trusted) whose issues intake may claim — anyone else's issue is skipped, because its text becomes agent prompts. limits.daily_attempts: implement attempts per repo per UTC day before the chain stops until tomorrow (0 = no ceiling). env: 'host' runs stages as plain processes; 'compose' runs every stage as root inside the product's own docker-compose worker (must publish the scenario ports on 127.0.0.1) or the fallback image with cache volumes. Machine modes: env.<platform>.snapshot defaults to the 'shared-base' alias, which resolves per platform to the fleet dev base (foreman base bake — node/python/go/pi + e2e Chromium + penthera); a per-repo foreman bake <slug> layers on the alias and switches the repo to <slug>-base. docker-cloud restores a cloud snapshot via the @docker/sandboxes SDK (DOCKER_ID + DOCKER_PAT with sandbox:use; no host KVM) and defaults to a cloud-priced 10 implement attempts/day because each lap is a metered sandbox-hour.",
    repo: target,
    slug,
    default_branch: branch,
    attempts: 3,
    merge: { method: "squash", required_checks: ["*"] as string[], ci_grace_seconds: 600, delete_branch: true },
    models: { default: { provider: "SET-ME", model: "SET-ME", thinking: "medium", fallback: [] as string[] } },
    timeouts: { stage_minutes: 60, checks_minutes: 30, readiness_seconds: 120, probe_ms: 10000 },
    scenario: { ports, runtime: "runtime.json", holdout: "holdout.json" },
    skip_labels: [] as string[],
    trusted_authors: [] as string[],
    // the product's own credentials (NAMES only; values live in
    // state/repos/<slug>/secrets.env, 600, written via `dark-factory secrets`).
    // A declared name that is unset makes ticks skip until it is provided.
    secrets: [] as string[],
    // limits is intentionally omitted: the loader defaults host/compose to 60
    // and docker-cloud to a cloud-priced 10, so a later mode switch inherits
    // the right ceiling without an operator edit
    // PRD-delivery acceptance (docs/acceptance.md): e2e ON by default (it
    // skips until a suite exists); prd_check and security turn on through a
    // config patch after onboarding, once it has a runtime scenario the
    // product can serve from, because they spend tokens / file issues
    acceptance: { e2e: true, prd_check: false, security: false },
    // deterministic structure gate (docs/code-quality.md): the explicit
    // defaults make the policy visible at onboarding; omit the block to use
    // the same values from the loader
    quality: { enabled: true, soft_file_lines: 400, max_file_lines: 800, max_new_file_lines: 800, max_test_lines: 1500 },
    env: {
      mode: "host",
      compose_file: "docker-compose.yml",
      service: "worker",
      image: "ubuntu:24.04",
      pass_env: ["OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "ZAI_API_KEY", "DEEPSEEK_API_KEY", "GITHUB_TOKEN"],
      // the shared dev base token, ready for a mode switch: `shared-base`
      // resolves per platform through state/base-snapshot.json (foreman base
      // bake). Clear a platform's snapshot to "" before a per-repo
      // `foreman bake <slug>`. InstaVM has no shared dev base (3 GiB cap).
      instabox: { snapshot: "shared-base" },
      boxd: { snapshot: "shared-base" },
      daytona: { snapshot: "shared-base" },
      e2b: { snapshot: "shared-base" },
      docker_cloud: { snapshot: "shared-base" },
    },
    pi: {
      binary: "pi",
      tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
      plan_tools: ["read", "bash", "grep", "find", "ls"],
      extra_args: [] as string[],
      web: { search: true, fetch: true },
    },
  };
  mkdirSync(repoCfgDir(stateDir, slug), { recursive: true });
  writeFileSync(join(repoCfgDir(stateDir, slug), "config.json"), JSON.stringify(cfg, null, 2) + "\n");
  const tplDir = join(import.meta.dir, "..", "templates");
  writeFileSync(
    join(repoCfgDir(stateDir, slug), "runtime.json"),
    readFileSync(join(tplDir, "runtime.json"), "utf8").replace(/"port":\s*\d+/, `"port": ${ports[0]}`)
  );
  writeFileSync(
    join(repoCfgDir(stateDir, slug), "holdout.json"),
    readFileSync(join(tplDir, "holdout.json"), "utf8").replace(/"port":\s*\d+/, `"port": ${ports[1]}`)
  );
  receipt(stateDir, `onboarded ${target} (slug: ${slug}, branch: ${branch}, ports: ${ports.join(" + ")})`, slug);
  return {
    already: false,
    slug,
    repo: target,
    default_branch: branch,
    ports,
    config_written: ["config.json", "runtime.json", "holdout.json"].map((f) => join(repoCfgDir(stateDir, slug), f)),
    next_steps: [
      "set models in config.json (default tier + per-stage overrides)",
      "walk every config decision with the operator — env.mode, acceptance (e2e / prd_check / security), quality (structure budgets), ui.enabled, discoveries, web grounding, scheduling, limits — before the first tick",
      "fill runtime.json + holdout.json probes for this product",
      "declare product secret NAMES in config.json (secrets: [...]) and upload values with dark-factory secrets <slug> --file <local.env>",
      "foreman backlog (or POST /repos/<slug>/backlog) to slice the PRD",
      "foreman tick / POST /repos/<slug>/tick for the first lap (spends tokens)",
    ],
  };
}

/**
 * Bake the repo's golden snapshot on its machine platform: boot from the
 * configured snapshot (an enrichment) or the platform's first-bake base,
 * clone the repo, run the repo's `bake` shell (install deps...), snapshot it
 * as `<slug>-base`, and record the name in the repo config. Idempotent — the
 * old bake machine is rebuilt and the snapshot overwritten.
 */
export async function opsBake(stateDir: string, slug: string, opts: { boxdClient?: any; from?: string; name?: string } = {}): Promise<{
  machine: string;
  snapshot: string;
  snapshotId: string;
  platform: "instabox" | "daytona" | "e2b" | "instavm" | "boxd" | "docker-cloud";
  rootSizeBytes?: number;
  dataSizeBytes?: number;
  config_updated: boolean;
}> {
  const cfg = loadRepoConfig(join(repoCfgDir(stateDir, slug), "config.json"));
  // the newer machine platforms bake differently (daytona: sandbox →
  // mutate → snapshot; e2b/instavm: definition-based remote builds; boxd:
  // machine → mutate → snapshots.create; docker-cloud: restore → mutate →
  // snapshot) — each has its own path below; instabox keeps the original
  // machine flow
  if (cfg.env.mode === "daytona") return bakeDaytona(stateDir, cfg, slug, opts);
  if (cfg.env.mode === "e2b") return bakeE2b(stateDir, cfg, slug, opts);
  if (cfg.env.mode === "instavm") return bakeInstavm(stateDir, cfg, slug, opts);
  if (cfg.env.mode === "boxd") return bakeBoxd(stateDir, cfg, slug, opts);
  if (cfg.env.mode === "docker-cloud") return bakeDockerCloud(stateDir, cfg, slug, opts);
  if (cfg.env.mode !== "instabox")
    throw new Error(`bake applies to machine-mode repos (got env.mode "${cfg.env.mode}")`);
  const ibx = cfg.env.instabox;
  const ib = InstaBox.fromEnv(ibx);
  const name = `pdf-bake-${sanitizeMachinePart(slug)}`;

  // The configured snapshot decides what this bake layers on (basebake.ts):
  // an alias boots that fleet/stack base, saves a per-repo `<slug>-base` and
  // switches the config to it; an empty value boots the platform template;
  // a literal enriches that repo-owned snapshot in place.
  const names = resolveRepoBakeNames(stateDir, slug, "instabox", ibx.snapshot, opts);
  const baseSnap = names.from
    ? (await ib.listSnapshots()).find((s) => s.name === resolveSnapshotName(stateDir, names.from!, "instabox"))
    : undefined;
  if (names.from && !baseSnap) throw new Error(`instabox snapshot "${names.from}" not found — bake it first: foreman base bake --platform instabox --name <versioned-name>`);

  receipt(
    stateDir,
    `bake ${slug}: booting machine ${name} from ${baseSnap ? `snapshot ${baseSnap.name}` : `template ${ibx.template}`}`,
    slug
  );
  const existing = await ib.machineByName(name);
  if (existing) await ib.deleteMachine(name);
  const op = await ib.createMachine({
    name,
    templateId: baseSnap ? undefined : ibx.template,
    snapshotId: baseSnap?.id,
    metadata: { factory: "1", bake: cfg.slug },
  });
  await ib.waitOperation(op.id);
  const machine = await ib.machineByName(name);
  if (!machine) throw new Error(`bake machine ${name} vanished after creation`);

  const envExports = (cfg.env.pass_env ?? [])
    .filter((k) => process.env[k] !== undefined && process.env[k] !== "")
    .map((k) => `export ${k}=${escapeSh(process.env[k]!)}`)
    .join("\n");
  // same GH_TOKEN/GITHUB_TOKEN mismatch resolution as bakeCloneScriptFor
  const ghBake = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  const ghExport = ghBake ? `export GITHUB_TOKEN=${escapeSh(ghBake)}` : "";
  const clone = [
    `set -eu`,
    envExports,
    ghExport,
    `if [ -n "\${GITHUB_TOKEN:-}" ]; then git config --global url."https://x-access-token:$GITHUB_TOKEN@github.com/".insteadOf "https://github.com/" 2>/dev/null || true; fi`,
    // same sudo prepare the lap bootstrap does (machine.ts): /data is a
    // root-owned fresh volume per machine — git can't create the work tree
    // until the parent dir is sudo-made and chowned to the ssh token user
    `P=$(dirname ${escapeSh(ibx.repo_dir)}); sudo -n mkdir -p "$P" 2>/dev/null || true; sudo -n chown -R "$(id -u):$(id -g)" "$P" 2>/dev/null || true`,
    `if [ ! -d ${escapeSh(ibx.repo_dir)}/.git ]; then git clone ${escapeSh(cfg.origin_url ?? `https://github.com/${cfg.repo}.git`)} ${escapeSh(ibx.repo_dir)}; fi`,
    `cd ${escapeSh(ibx.repo_dir)}`,
    `git fetch origin --prune >/dev/null 2>&1 || true`,
    `git reset --hard "origin/${cfg.default_branch}" >/dev/null`,
    `echo CLONE_OK`,
  ]
    .filter(Boolean)
    .join("\n");
  const tok = await ib.createSshToken(machine.id, { name: "bake", ttlSeconds: 8 * 3600 });
  const conn = { host: tok.host, port: tok.port, user: tok.token };
  const cloned = await machineBash(conn, clone, { timeoutMs: 15 * 60_000 });
  if (cloned.code !== 0 || !cloned.stdout.includes("CLONE_OK")) {
    throw new Error(`bake clone failed (exit ${cloned.code}): ${(cloned.stderr || cloned.stdout).trim().slice(0, 300)}`);
  }
  if (ibx.bake) {
    receipt(stateDir, `bake ${slug}: running bake script (${ibx.bake.length} chars)`, slug);
    const bakeScript = `set -eu\ncd ${escapeSh(ibx.repo_dir)}\nprintf %s ${Buffer.from(ibx.bake, "utf8").toString("base64")} | base64 -d | bash\n`;
    const res = await machineBash(conn, bakeScript, { timeoutMs: 120 * 60_000 });
    if (res.code !== 0) {
      throw new Error(`bake script failed (exit ${res.code}): ${(res.stderr || res.stdout).trim().slice(0, 500)}`);
    }
  }
  if (browserAcceptanceOn(cfg)) {
    // the browser toolchain rides into THIS repo's golden snapshot (the
    // in-box smoke at its end fails the bake loudly when the platform
    // cannot carry a browser — docs/acceptance.md egress caveat)
    receipt(stateDir, `bake ${slug}: installing the browser toolchain (acceptance on)`, slug);
    const script = `set -eu\nprintf %s ${Buffer.from(browserBakeScript(), "utf8").toString("base64")} | base64 -d | bash\n`;
    const res = await machineBash(conn, script, { timeoutMs: 90 * 60_000 });
    if (res.code !== 0) {
      throw new Error(`browser toolchain bake failed (exit ${res.code}): ${(res.stderr || res.stdout).trim().slice(0, 500)}`);
    }
  }

  const snapName = names.name;
  let snap;
  try {
    snap = await ib.saveSnapshot(machine.id, snapName, {
      description: `pi-dark-factory golden environment for ${cfg.repo}`,
    });
  } catch (e) {
    // snapshot names are UNIQUE on the platform — a same-name save 409s.
    // An enrichment re-bake (the config already names the snapshot) hits
    // exactly this: delete the old one and retry. Pause instabox repos
    // around a shared-base re-bake — in the delete→save window, new
    // machine boots for that snapshot name fail once.
    if (!(e instanceof InstaBoxError && e.status === 409)) throw e;
    const olds = (await ib.listSnapshots()).filter((s) => s.name === snapName);
    for (const o of olds) await ib.deleteSnapshot(o.id);
    receipt(stateDir, `bake ${slug}: snapshot "${snapName}" already existed — deleted old, re-saving (the config now keeps the same name)`, slug);
    snap = await ib.saveSnapshot(machine.id, snapName, {
      description: `pi-dark-factory golden environment for ${cfg.repo}`,
    });
  }
  await ib.deleteMachine(name);

  let config_updated = false;
  const cfgPath = join(repoCfgDir(stateDir, slug), "config.json");
  if (names.switchConfig) {
    const raw = JSON.parse(readFileSync(cfgPath, "utf8"));
    raw.env = raw.env ?? {};
    raw.env.instabox = { ...(raw.env.instabox ?? {}), snapshot: snapName };
    writeFileSync(cfgPath, JSON.stringify(raw, null, 2) + "\n");
    config_updated = true;
  }
  receipt(stateDir, `bake ${slug}: snapshot ${snapName} ready (${Math.round((snap.rootSizeBytes ?? 0) / 2 ** 30)} GiB root)`, slug);
  return {
    machine: name,
    snapshot: snapName,
    snapshotId: snap.id,
    platform: "instabox",
    rootSizeBytes: snap.rootSizeBytes,
    dataSizeBytes: snap.dataSizeBytes,
    config_updated,
  };
}

/** The clone+fetch+reset script every machine bake runs after boot (the
 *  platform twin of the instabox bake's clone block): pass_env exports, the
 *  token insteadOf rewrite, clone or fetch into repo_dir, hard-reset to the
 *  default branch's origin tip. */
function bakeCloneScriptFor(cfg: RepoConfig, repoDir: string): string {
  const envExports = (cfg.env.pass_env ?? [])
    .filter((k) => process.env[k] !== undefined && process.env[k] !== "")
    .map((k) => `export ${k}=${escapeSh(process.env[k]!)}`)
    .join("\n");
  // the service env names the token GH_TOKEN while pass_env lists
  // GITHUB_TOKEN — resolve either, or a private-repo bake clone silently
  // runs anonymous (observed: bake 128 "could not read Username",
  // 2026-11-13; the same class buildMachineEnvFile documents)
  const ghBake = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  const ghExport = ghBake ? `export GITHUB_TOKEN=${escapeSh(ghBake)}` : "";
  return [
    `set -eu`,
    envExports,
    ghExport,
    `if [ -n "\${GITHUB_TOKEN:-}" ]; then git config --global url."https://x-access-token:$GITHUB_TOKEN@github.com/".insteadOf "https://github.com/" 2>/dev/null || true; fi`,
    `P=$(dirname ${escapeSh(repoDir)}); sudo -n mkdir -p "$P" 2>/dev/null || true; sudo -n chown -R "$(id -u):$(id -g)" "$P" 2>/dev/null || true`,
    `if [ ! -d ${escapeSh(repoDir)}/.git ]; then git clone ${escapeSh(cfg.origin_url ?? `https://github.com/${cfg.repo}.git`)} ${escapeSh(repoDir)}; fi`,
    `cd ${escapeSh(repoDir)}`,
    `git fetch origin --prune >/dev/null 2>&1 || true`,
    `git reset --hard "origin/${cfg.default_branch}" >/dev/null`,
    `echo CLONE_OK`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function bakeScriptRunner(cfg: RepoConfig, repoDir: string, platform: "daytona" | "docker-cloud" = "daytona"): string {
  const bake = ((platform === "docker-cloud" ? cfg.env.docker_cloud?.bake : cfg.env.daytona?.bake) ?? "").trim();
  const parts = [`set -eu\ncd ${escapeSh(repoDir)}`];
  if (bake) parts.push(`printf %s ${Buffer.from(bake, "utf8").toString("base64")} | base64 -d | bash`);
  else parts.push(`echo BAKE_SKIPPED`);
  if (browserAcceptanceOn(cfg)) parts.push(browserBakeScript());
  return parts.join("\n");
}

/** browser acceptance turned on for this repo (either capability needs the
 *  toolchain baked into the golden snapshot / installed on the host) */
function browserAcceptanceOn(cfg: RepoConfig): boolean {
  return !!(cfg.acceptance?.e2e || cfg.acceptance?.prd_check);
}

/** Write env.<platform>.snapshot = <name> into the repo config the way the
 *  instabox bake does when it first names the golden snapshot. force=true
 *  overwrites an existing value (the boxd first bake: the config may carry
 *  the default base name and must still be repointed at the per-repo one). */
export function writeSnapshotToConfig(stateDir: string, slug: string, platform: "daytona" | "e2b" | "instavm" | "boxd" | "docker-cloud", snapName: string, force = false): boolean {
  const cfgPath = join(repoCfgDir(stateDir, slug), "config.json");
  const raw = JSON.parse(readFileSync(cfgPath, "utf8"));
  raw.env = raw.env ?? {};
  // the mode string and the env block key differ for docker-cloud ("docker-cloud"
  // vs "docker_cloud"); writing the mode string silently left the repo on its old
  // snapshot (caught by the per-repo bake validation, 2026-12-05).
  const envKey = platform === "docker-cloud" ? "docker_cloud" : platform;
  const existing = raw.env[envKey]?.snapshot;
  if (existing && !force) return false;
  raw.env[envKey] = { ...(raw.env[envKey] ?? {}), snapshot: snapName };
  writeFileSync(cfgPath, JSON.stringify(raw, null, 2) + "\n");
  return true;
}

/**
 * boxd bake: boot a microVM from the repo's golden snapshot (the shared boxd
 * base for a repo's first bake), clone, run the browser toolchain bake when
 * acceptance is on, capture with snapshots.create, delete the machine. Boxd
 * snapshots version latest-only — re-saving under an existing name bumps the
 * version, so an enrichment re-bake needs no delete dance. The capture
 * returns before the artifact lands: poll `get` until status flips ready.
 */
async function bakeBoxd(stateDir: string, cfg: RepoConfig, slug: string, opts: { boxdClient?: any; from?: string; name?: string } = {}): Promise<{
  machine: string; snapshot: string; snapshotId: string; platform: "instabox" | "daytona" | "e2b" | "instavm" | "boxd"; rootSizeBytes?: number; dataSizeBytes?: number; config_updated: boolean;
}> {
  const client = opts.boxdClient ?? boxdClientFromEnv();
  const bdx = cfg.env.boxd!;
  const name = `pdf-bake-${sanitizeMachinePart(slug)}`;
  // an alias boots that base and saves a per-repo <slug>-base (never the
  // base's own name — boxd re-saves version latest-only and would pollute
  // every repo on that base); a literal enriches that repo-owned snapshot
  const names = resolveRepoBakeNames(stateDir, slug, "boxd", bdx.snapshot, { ...opts, defaultLiteral: BOXD_DEFAULT_SNAPSHOT });
  const snapName = names.name;
  const bootFrom = resolveSnapshotName(stateDir, names.from ?? BOXD_DEFAULT_SNAPSHOT, "boxd");
  receipt(stateDir, `bake ${slug}: booting boxd machine ${name} from snapshot ${bootFrom}${names.switchConfig ? ` (layering on the base — saves ${snapName})` : ""}`, slug);
  const stale = await (client.machines as any).list({ region: "all" })
    .then((l: any) => ((l.machines ?? l) as any[]).find((m) => m.name === name) ?? null)
    .catch(() => null);
  if (stale) await (client.machines as any).delete(stale.id).catch(() => {});
  const machine = await (client.machines as any).create({
    name,
    fromSnapshot: bootFrom,
    labels: { factory: "1", bake: cfg.slug },
  });
  try {
    await raceDeadline((client.machines as any).waitUntilReady(machine.id, { timeoutMs: 120_000 }), 150_000);
    const ghBake = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? "";
    const clone = [`export GITHUB_TOKEN=${escapeSh(ghBake)}`, bootstrapScriptFor(cfg, cfg.default_branch)].join("\n");
    const cloned = await boxdBash(client, machine.id, clone, { timeoutMs: 15 * 60_000 });
    if (cloned.code !== 0 || !cloned.stdout.includes("BOOTSTRAP_OK")) {
      throw new Error(`bake clone failed (exit ${cloned.code}): ${(cloned.stderr || cloned.stdout).trim().slice(0, 300)}`);
    }
    const boxdBake = (bdx.bake ?? "").trim();
    if (boxdBake) {
      receipt(stateDir, `bake ${slug}: running boxd bake script (${boxdBake.length} chars)`, slug);
      const script = `set -eu\ncd ${escapeSh(bdx.repo_dir ?? "/home/boxd/repo")}\nprintf %s ${Buffer.from(boxdBake, "utf8").toString("base64")} | base64 -d | bash\n`;
      const res = await boxdBash(client, machine.id, script, { timeoutMs: 120 * 60_000 });
      if (res.code !== 0) {
        throw new Error(`bake script failed (exit ${res.code}): ${(res.stderr || res.stdout).trim().slice(0, 500)}`);
      }
    }
    if (browserAcceptanceOn(cfg)) {
      receipt(stateDir, `bake ${slug}: installing the browser toolchain (acceptance on)`, slug);
      const script = `set -eu\nprintf %s ${Buffer.from(browserBakeScript(), "utf8").toString("base64")} | base64 -d | bash\n`;
      const res = await boxdBash(client, machine.id, script, { timeoutMs: 90 * 60_000 });
      if (res.code !== 0) {
        throw new Error(`browser toolchain bake failed (exit ${res.code}): ${(res.stderr || res.stdout).trim().slice(0, 500)}`);
      }
    }
    receipt(stateDir, `bake ${slug}: capturing snapshot ${snapName} (boxd re-saves version latest-only)`, slug);
    await raceDeadline((client.snapshots as any).create(machine.id, snapName), 60_000);
    // create returns BEFORE the artifact lands — poll until the version is ready
    let snap: any = null;
    const snapTimeoutMs = Number(process.env.PDF_BOXD_SNAPSHOT_TIMEOUT_MS ?? 30 * 60_000);
    const deadline = Date.now() + snapTimeoutMs;
    for (;;) {
      snap = await raceDeadline((client.snapshots as any).get(snapName), 30_000);
      if (snap?.status === "failed") throw new Error(`boxd snapshot ${snapName} failed platform-side`);
      if (snap?.status === "ready" && snap?.version != null) break;
      if (Date.now() > deadline) throw new Error(`boxd snapshot ${snapName} still pending after ${Math.round(snapTimeoutMs / 60_000)} min`);
      await new Promise((r) => setTimeout(r, Number(process.env.PDF_BOXD_SNAPSHOT_POLL_MS ?? 10_000)));
    }
    receipt(stateDir, `bake ${slug}: snapshot ${snapName} ready (${Math.round((snap.sizeBytes ?? 0) / 2 ** 30)} GiB)`, slug);
    return {
      machine: name,
      snapshot: snapName,
      snapshotId: snap.id,
      platform: "boxd",
      rootSizeBytes: snap.sizeBytes,
      config_updated: writeSnapshotToConfig(stateDir, slug, "boxd", snapName, names.switchConfig),
    };
  } finally {
    // the bake machine is always safe to lose — even on a failed capture
    await (client.machines as any).delete(machine.id).catch(() => {});
  }
}

/**
 * Daytona bake: boot a sandbox (from the configured snapshot — an
 * ENRICHMENT, not a replacement — or node:22-bookworm for a repo's first
 * bake), clone, run the bake script, stop, snapshot-from-sandbox, delete.
 * Container snapshots require a stopped sandbox.
 */
async function bakeDaytona(stateDir: string, cfg: RepoConfig, slug: string, opts: { from?: string; name?: string } = {}): Promise<{
  machine: string; snapshot: string; snapshotId: string; platform: "instabox" | "daytona" | "e2b" | "instavm" | "boxd"; rootSizeBytes?: number; dataSizeBytes?: number; config_updated: boolean;
}> {
  const client = daytonaClientFromEnv();
  const dx = cfg.env.daytona!;
  const name = `pdf-bake-${sanitizeMachinePart(slug)}`;
  const names = resolveRepoBakeNames(stateDir, slug, "daytona", dx.snapshot, opts);
  const snapName = names.name;
  const bootFrom = names.from ? resolveSnapshotName(stateDir, names.from, "daytona") : null;
  receipt(stateDir, `bake ${slug}: booting daytona sandbox ${name} from ${bootFrom ? `snapshot ${bootFrom}` : "node:22-bookworm"}`, slug);
  const labels = { factory: "1", bake: slug };
  // a previous failed bake's same-name sandbox lingers in a state where
  // get-by-name may still 404 while the NAME is already reserved (recorded:
  // create 409s "already exists" right after a 404, bake 2026-11-13) —
  // clear the name, and on a still-reserved name retry the sweep a few
  // times before giving up, the way the instabox bake's 409 path does
  let sandbox: any = null;
  for (let attempt = 0; attempt < 3 && !sandbox; attempt++) {
    try {
      const old = await client.get(name);
      if (old) await client.delete(old);
    } catch {}
    await new Promise((r) => setTimeout(r, 5000));
    try {
      sandbox = bootFrom
        ? await client.create({ snapshot: bootFrom, name, labels }, { timeout: 600 })
        : await client.create({ image: "node:22-bookworm", name, labels }, { timeout: 600 });
    } catch (e: any) {
      if (attempt === 2 || !/already exists|conflict|409/i.test(String(e?.message ?? e))) throw e;
      receipt(stateDir, `bake ${slug}: daytona name still reserved — sweeping again (attempt ${attempt + 1})`, slug);
    }
  }
  if (!sandbox) throw new Error(`bake ${slug}: daytona bake sandbox "${name}" could not be created (name reserved by a leftover)`);
  try {
    const cloned = await daytonaBash(sandbox, bakeCloneScriptFor(cfg, dx.repo_dir), { timeoutMs: 15 * 60_000 });
    if (cloned.code !== 0 || !cloned.stdout.includes("CLONE_OK")) {
      throw new Error(`bake clone failed (exit ${cloned.code}): ${(cloned.stderr || cloned.stdout).trim().slice(0, 300)}`);
    }
    const baked = await daytonaBash(sandbox, bakeScriptRunner(cfg, dx.repo_dir), { timeoutMs: 120 * 60_000 });
    if (baked.code !== 0 && !baked.stdout.includes("BAKE_SKIPPED")) {
      throw new Error(`bake script failed (exit ${baked.code}): ${(baked.stderr || baked.stdout).trim().slice(0, 500)}`);
    }
    // snapshot-from-sandbox requires a STOPPED container sandbox
    await client.stop(sandbox);
    // snapshot names are unique per org — an enrichment re-bake over the same
    // name deletes the old snapshot first (the delete→save window pauses new
    // boots of that snapshot, same caveat as the instabox flow)
    try {
      const page = await client.snapshot.list({});
      for (const s of page.items ?? []) {
        if (s.name === snapName) await client.snapshot.delete(s.id ?? snapName);
      }
    } catch {}
    await sandbox.createSnapshot(snapName, 1800);
    receipt(stateDir, `bake ${slug}: daytona snapshot ${snapName} saved`, slug);
  } finally {
    await client.delete(sandbox).catch(() => {});
  }
  const config_updated = writeSnapshotToConfig(stateDir, slug, "daytona", snapName, names.switchConfig);
  return { machine: name, snapshot: snapName, snapshotId: snapName, platform: "daytona", config_updated };
}

/**
 * docker-cloud bake: restore the fleet base snapshot, clone the repo, run the
 * repo's env.docker_cloud.bake plus the browser toolchain when acceptance is
 * on, scrub credentials, snapshot as `<slug>-base`, delete the bake sandbox.
 * The snapshot is the per-repo golden environment every lap restores.
 */
async function bakeDockerCloud(
  stateDir: string,
  cfg: RepoConfig,
  slug: string,
  opts: { from?: string; name?: string } = {}
): Promise<{
  machine: string;
  snapshot: string;
  snapshotId: string;
  platform: "instabox" | "daytona" | "e2b" | "instavm" | "boxd" | "docker-cloud";
  rootSizeBytes?: number;
  dataSizeBytes?: number;
  config_updated: boolean;
}> {
  const client = dockerCloudFromEnv();
  const dx = cfg.env.docker_cloud!;
  // see basebake: a failed bake's sandbox display name stays reserved
  const name = `pdf-bake-${sanitizeMachinePart(slug).slice(0, 40)}-${Date.now().toString(36).slice(-5)}`;
  const names = resolveRepoBakeNames(stateDir, slug, "docker-cloud", dx.snapshot, opts);
  // cloud snapshot values are account resource names ("snapshots/<uid>"), not
  // display tags; a re-bake of a repo already on a literal must not try to
  // use that resource name as the new snapshot's display name. Display names
  // are unique per account, so every bake gets a versioned suffix; the config
  // stores the returned resource name, not this label.
  const baseDisplay = /^snapshots\//.test(names.name) ? `${sanitizeMachinePart(slug)}-base` : names.name;
  const displayName = `${baseDisplay}-${Date.now().toString(36).slice(-5)}`;
  const bootFrom = resolveSnapshotName(stateDir, names.from ?? "shared-base", "docker-cloud");
  receipt(stateDir, `bake ${slug}: restoring Docker Cloud sandbox ${name} from snapshot ${bootFrom}${names.switchConfig ? ` (layering on the base — saves ${displayName})` : ""}`, slug);
  let sandbox: any;
  try {
    try {
      const old = await client.getSandbox(name);
      await old.delete({ force: true }, { timeoutMs: 60_000 }).catch(() => {});
      if (old.waitUntilDeleted) await old.waitUntilDeleted({ timeoutMs: 60_000 }).catch(() => {});
    } catch {}
    const base = await client.getSnapshot(bootFrom);
    sandbox = await base.restore(
      {
        displayName: name,
        launchOverrides: withNetworkPolicies(
          { labels: { factory: "1", bake: slug } },
          dockerCloudNetworkPolicies(),
          "networkPolicies"
        ),
      },
      { timeoutMs: 300_000, idempotencyKey: `repo-bake-${slug}-${Date.now()}` }
    );
    await sandbox.waitUntilRunning({ timeoutMs: 300_000 });
    await sandbox.renewTimeout?.({ timeoutMs: 120 * 60_000 }).catch(() => {});
    await sandbox.setOnTimeout?.({ onTimeout: "delete" }).catch(() => {});

    const cloned = await dockerCloudBash(sandbox, bakeCloneScriptFor(cfg, dx.repo_dir), { timeoutMs: 15 * 60_000 });
    if (cloned.code !== 0 || !cloned.stdout.includes("CLONE_OK")) {
      throw new Error(`bake clone failed (exit ${cloned.code}): ${(cloned.stderr || cloned.stdout).trim().slice(0, 300)}`);
    }
    const baked = await dockerCloudBash(sandbox, bakeScriptRunner(cfg, dx.repo_dir, "docker-cloud"), { timeoutMs: 120 * 60_000 });
    if (baked.code !== 0 && !baked.stdout.includes("BAKE_SKIPPED")) {
      throw new Error(`bake script failed (exit ${baked.code}): ${(baked.stderr || baked.stdout).trim().slice(0, 500)}`);
    }
    // a snapshot captures the filesystem, so the clone's token config and
    // any pi auth files must be gone before the capture; tokens live in the
    // lap env, never in the golden image
    const scrub = [
      `set -u`,
      `rm -f "$HOME/.gitconfig" "$HOME/.pi/agent/auth.json" "$HOME/.pi/agent/models.json" 2>/dev/null || true`,
      `rm -rf "$HOME/.config/gh" 2>/dev/null || true`,
      `echo SCRUB_OK`,
    ].join("\n");
    const scrubbed = await dockerCloudBash(sandbox, scrub, { timeoutMs: 60_000 });
    if (scrubbed.code !== 0 || !scrubbed.stdout.includes("SCRUB_OK"))
      throw new Error(`bake scrub failed (exit ${scrubbed.code}): ${(scrubbed.stderr || scrubbed.stdout).trim().slice(0, 400)}`);
    // A multi-GB snapshot is the one place a credential would persist. Verify
    // the scrub actually took effect before capturing it.
    const check = [
      `set -u`,
      `REPO_DIR=${escapeSh(dx.repo_dir)}`,
      `BAD=$(grep -RIl --exclude-dir=node_modules --exclude-dir=.git -E 'x-access-token|ghp_|github_pat_|gho_|ghs_' "$HOME" 2>/dev/null | head -5 || true)`,
      `if [ -f "$REPO_DIR/.git/config" ] && grep -Eq 'x-access-token|ghp_|github_pat_|gho_|ghs_' "$REPO_DIR/.git/config"; then BAD="$BAD $REPO_DIR/.git/config"; fi`,
      `if [ -n "$BAD" ]; then echo "TOKEN_RESIDUE:$BAD"; exit 33; fi`,
      `echo SCRUB_CLEAN`,
    ].join("\n");
    const checked = await dockerCloudBash(sandbox, check, { timeoutMs: 60_000 });
    if (checked.code !== 0 || !checked.stdout.includes("SCRUB_CLEAN"))
      throw new Error(
        `bake scrub verification failed (exit ${checked.code}): ${(checked.stdout || checked.stderr).trim().slice(0, 500)} — refusing to snapshot a credential-bearing filesystem`
      );

    receipt(stateDir, `bake ${slug}: capturing cloud snapshot ${displayName}`, slug);
    const snap = await sandbox.snapshot(
      { displayName, description: `pi-dark-factory golden environment for ${cfg.repo}`, captureMode: "disk" },
      { timeoutMs: 300_000, idempotencyKey: `repo-snapshot-${slug}-${Date.now()}` }
    );
    await snap.waitUntilReady({ timeoutMs: 60 * 60_000 });
    // the resource name is always new after a snapshot; always repoint the
    // config, or a re-bake leaves the repo booting the previous snapshot
    const config_updated = writeSnapshotToConfig(stateDir, slug, "docker-cloud", snap.name, true);
    const size = Number(snap.totalSizeBytes ?? 0);
    receipt(stateDir, `bake ${slug}: cloud snapshot ${displayName} ready (${Math.round(size / 2 ** 30)} GiB)`, slug);
    return {
      machine: name,
      snapshot: snap.name,
      snapshotId: snap.name,
      platform: "docker-cloud",
      rootSizeBytes: Number.isFinite(size) && size > 0 ? size : undefined,
      config_updated,
    };
  } finally {
    try {
      if (sandbox) {
        // snapshot changed the resource version; refresh before deleting
        if (sandbox.refresh) sandbox = await sandbox.refresh().catch(() => sandbox);
        const deleted = await sandbox.delete({ force: true }, { timeoutMs: 60_000 }).catch(() => null);
        if ((deleted ?? sandbox).waitUntilDeleted) await (deleted ?? sandbox).waitUntilDeleted({ timeoutMs: 60_000 }).catch(() => {});
      }
    } catch {}
    await client.close().catch(() => {});
  }
}

/**
 * E2B bake: a definition-based remote template build (Build System 2.0 —
 * no runtime mutate-and-commit exists). First bake builds on node:22-bookworm
 * with bun + git + curl + python3 installed; an enrichment re-bake layers on
 * the CURRENT template (fromTemplate), so the repo's own deps are preserved
 * the same way the instabox flow preserves them. A shared dev base
 * (basebake.ts) starts from E2B's `base` image instead, which carries gh too.
 */
async function bakeE2b(stateDir: string, cfg: RepoConfig, slug: string, opts: { from?: string; name?: string } = {}): Promise<{
  machine: string; snapshot: string; snapshotId: string; platform: "instabox" | "daytona" | "e2b" | "instavm" | "boxd"; rootSizeBytes?: number; dataSizeBytes?: number; config_updated: boolean;
}> {
  const Template = E2bTemplate;
  const ex = cfg.env.e2b!;
  const names = resolveRepoBakeNames(stateDir, slug, "e2b", ex.snapshot, opts);
  const snapName = names.name;
  const from = names.from ? resolveSnapshotName(stateDir, names.from, "e2b") : null;
  receipt(stateDir, `bake ${slug}: building e2b template ${snapName}${from ? ` from ${from}` : ""}`, slug);
  const cloneUrl = cfg.origin_url ?? `https://github.com/${cfg.repo}.git`;
  let t;
  if (from) {
    t = Template().fromTemplate(from);
  } else {
    // system installs run as root — the builder's default user cannot touch
    // /var/lib/apt (recorded: permission-denied lock, bake 2026-11-13)
    t = Template()
      .fromImage("node:22-bookworm")
      .runCmd("curl -fsSL https://bun.sh/install | bash", { user: "root" })
      .runCmd("apt-get update && apt-get install -y git curl python3 ca-certificates && rm -rf /var/lib/apt/lists/*", { user: "root" });
  }
  // private repos need the token — Template.gitClone only does anonymous
  // https (recorded: "could not read Username", bake 2026-11-13), so clone
  // via a runCmd with the factory's insteadOf rewrite, exactly like the
  // instabox/machine bakes. Clone and bake run as the builder's DEFAULT user
  // (its own home is writable; a root-owned clone left the default user
  // unable to write — recorded bake 2026-11-13); only system installs run as
  // root. The builder echoes RUN lines into its logs, so the token is
  // redacted from every receipt line below.
  const ghToken = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  const redact = (line: string) =>
    ghToken ? line.split(ghToken).join("***GH_TOKEN***") : line;
  const auth = ghToken ? `git config --global url."https://x-access-token:${ghToken}@github.com/".insteadOf "https://github.com/" && ` : "";
  t = t.runCmd(`${auth}git clone ${cloneUrl} ${ex.repo_dir}`);
  const bake = (ex.bake ?? "").trim();
  if (bake) t = t.runCmd(`cd ${ex.repo_dir} && ${bake}`);
  if (browserAcceptanceOn(cfg)) {
    receipt(stateDir, `bake ${slug}: adding the browser toolchain to the template build`, slug);
    // system installs as root; the toolchain at /opt stays world-readable
    t = t.runCmd(browserBakeScript(), { user: "root" });
  }
  // Template.build caps: 1 h build, 20 concurrent (Hobby and Pro)
  const info = await Template.build(t, snapName, { cpuCount: 2, memoryMB: 4096, onBuildLogs: (chunk) => receipt(stateDir, `bake ${slug}: ${redact(String(chunk).trimEnd()).slice(0, 200)}`, slug) });
  const config_updated = writeSnapshotToConfig(stateDir, slug, "e2b", snapName, names.switchConfig);
  receipt(stateDir, `bake ${slug}: e2b template ${snapName} ready (${info.templateId})`, slug);
  return { machine: "(template build)", snapshot: snapName, snapshotId: String(info.templateId ?? snapName), platform: "e2b", config_updated };
}

/**
 * InstaVM bake: the documented snapshot build (POST /v1/snapshots) — an OCI
 * base + build_args: the platform clones the repo into /app/repo (the
 * default repo_dir), runs post_build_cmd (the bake script), and registers
 * the snapshot async. An enrichment re-bake rebuilds the same name (the old
 * snapshot is deleted first; new boots of that name fail once in the window).
 */
async function bakeInstavm(stateDir: string, cfg: RepoConfig, slug: string, opts: { from?: string; name?: string } = {}): Promise<{
  machine: string; snapshot: string; snapshotId: string; platform: "instabox" | "daytona" | "e2b" | "instavm" | "boxd"; rootSizeBytes?: number; dataSizeBytes?: number; config_updated: boolean;
}> {
  const client = instavmClientFromEnv(cfg);
  const ix = cfg.env.instavm!;
  // InstaVM builds always start from an OCI image — a base snapshot cannot
  // be layered, so a base alias (or --from) is refused with the reason.
  if (opts.from) throw new Error("instavm bakes always start from an OCI image — --from is not supported; install deps in env.instavm.bake");
  const names = resolveRepoBakeNames(stateDir, slug, "instavm", ix.snapshot, opts);
  if (names.from && readBases(stateDir)[names.from])
    throw new Error(
      `"${names.from}" is a base alias, and InstaVM has no shared dev base — clear env.instavm.snapshot to build a per-repo snapshot, or use a literal name and install deps in env.instavm.bake`
    );
  const snapName = names.name;
  receipt(stateDir, `bake ${slug}: building instavm snapshot ${snapName}`, slug);
  // delete a same-name snapshot first so the rebuild lands (names are unique)
  try {
    const existing = await client.request("GET", "/v1/snapshots");
    const items = Array.isArray(existing) ? existing : (existing?.snapshots ?? existing?.items ?? []);
    for (const s of items) if (s.name === snapName) await client.request("DELETE", `/v1/snapshots/${s.id ?? s.snapshot_id}`);
  } catch {}
  const bake = (ix.bake ?? "").trim();
  const ghToken = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  const postBuild =
    (bake ? `cd ${escapeSh(ix.repo_dir)} && ${bake}` : `cd ${escapeSh(ix.repo_dir)} && echo BAKE_SKIPPED`) +
    (browserAcceptanceOn(cfg) ? `\n${browserBakeScript()}` : "");
  const body = {
    oci_image: "ubuntu:24.04",
    name: snapName,
    vcpu_count: 2,
    memory_mb: 4096,
    build_args: {
      // UNVERIFIED until the gating smoke: git_clone_url lands in /app/repo,
      // envs hold build-time secrets (never runtime), post_build_cmd is shell
      git_clone_url: cfg.origin_url ?? `https://github.com/${cfg.repo}.git`,
      git_clone_branch: cfg.default_branch,
      ...(ghToken ? { envs: { GITHUB_TOKEN: ghToken } } : {}),
      post_build_cmd: postBuild,
      disk_size_gb: 8,
    },
    type: "user",
  };
  let res: any;
  try {
    res = await client.request("POST", "/v1/snapshots", body);
  } catch (e: any) {
    throw new Error(`instavm snapshot build request failed: ${String(e?.message ?? e).slice(0, 300)}`);
  }
  const snapId = String(res?.id ?? res?.snapshot_id ?? "");
  if (!snapId) throw new Error(`instavm snapshot build returned no id: ${JSON.stringify(res).slice(0, 200)}`);
  // async Celery build — poll status until ready (up to 60 min)
  const deadline = Date.now() + 60 * 60_000;
  for (;;) {
    const info = await client.request("GET", `/v1/snapshots/${snapId}`);
    const status = String(info?.status ?? "").toLowerCase();
    if (status === "ready" || status === "active" || status === "available" || status === "complete") break;
    if (status === "error" || status === "failed") {
      throw new Error(`instavm snapshot build failed: ${String(info?.last_error ?? JSON.stringify(info)).slice(0, 400)}`);
    }
    if (Date.now() > deadline) throw new Error(`instavm snapshot build timed out after 60 min (status ${status})`);
    await new Promise((r) => setTimeout(r, 10_000));
  }
  const config_updated = writeSnapshotToConfig(stateDir, slug, "instavm", snapName, names.switchConfig);
  receipt(stateDir, `bake ${slug}: instavm snapshot ${snapName} ready (${snapId})`, slug);
  return { machine: "(snapshot build)", snapshot: snapName, snapshotId: snapId, platform: "instavm", config_updated };
}

export function opsScenarioSet(stateDir: string, slug: string, kind: "runtime" | "holdout", content: string) {
  const dir = repoCfgDir(stateDir, slug);
  if (!existsSync(join(dir, "config.json"))) throw new Error(`repo ${slug} is not onboarded`);
  JSON.parse(content); // syntactic check first
  // validate before it can ever reach a lap: write to a temp path, parse as a
  // scenario, only then commit; on any failure the temp file dies with it
  const tmp = join(dir, `${kind}.json.candidate-${Date.now()}`);
  writeFileSync(tmp, content);
  try {
    const spec = loadScenario(tmp);
    // upload-time probe lint — the same deterministic hazards the --lint
    // dry run rejects (quoted $PORT, bare parens in URLs, unknown tokens)
    // must never reach a lap: "a bad scenario can never burn a lap" only
    // holds if the write path checks what the bench checks (magpie
    // postmortem 2026-10-25, incident 10: lint passed the file that
    // burned the laps)
    const { errors } = lintProbes(spec);
    if (errors.length > 0) throw new Error(errors.join("; "));
  } catch (e: any) {
    rmSync(tmp, { force: true });
    throw new Error(`rejected ${kind}.json: ${e.message}`);
  }
  const path = join(dir, `${kind}.json`);
  rmSync(path, { force: true });
  mvSync(tmp, path);
  receipt(stateDir, `scenario ${kind}.json updated for ${slug} (validated)`, slug);
  // the world the blocked issues' fuses were measured against just changed
  bumpInputsEpoch(stateDir, slug);
  return { ok: true, path };
}

/** Probe-level lint shared by the upload path and the --lint dry run:
 * deterministic authoring hazards reject (they can only burn laps);
 * classic traps warn. "A bad scenario can never burn a lap" only holds
 * when the write path runs the same checks as the bench. */
function lintProbes(spec: ReturnType<typeof loadScenario>): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const KNOWN = /^(status|status_in|json|body_contains|body_matches|exit|max_ms):/;
  for (const p of spec.probes ?? []) {
    for (const t of (p.expect ?? "").trim().split(/\s+/).filter(Boolean)) {
      if (!KNOWN.test(t))
        errors.push(
          `probe ${p.id}: unknown token "${t}" — expect values cannot contain spaces (tokens split on whitespace; use body_matches with \\s patterns)`
        );
      if (t.startsWith("body_matches:")) {
        try {
          new RegExp(t.slice("body_matches:".length));
        } catch {
          errors.push(`probe ${p.id}: body_matches regex does not compile — the matcher is a JavaScript RegExp (not ERE/BRE)`);
        }
      }
    }
    // single-quoted $PORT never expands: the probe curls a literal "$PORT"
    // and every attempt dies as 000/exit 6 while the app is perfectly up
    // (magpie postmortem 2026-10-25, incident 10 — lint passed the file).
    // A regex can't tell an OPENING quote from a closing one, so walk the
    // quote state the way the shell does.
    const cmd = p.command ?? "";
    let inSquote = false;
    for (let i = 0; i < cmd.length; i++) {
      if (cmd[i] === "'") inSquote = !inSquote;
      else if (inSquote && cmd.startsWith("$PORT", i)) {
        errors.push(
          `probe ${p.id}: '$PORT' in single quotes never expands — the shell treats it as a literal string; use double quotes or no quotes around $PORT`
        );
        break;
      }
    }
    // a bare URL with ( or ) is a shell syntax error before curl even runs
    // — percent-encode them (%28/%29); parens inside single quotes are
    // literal, so test the command with its single-quoted stretches blanked
    // (same incident, same lint gap)
    const unquoted = cmd.replace(/'[^']*'/g, (m) => " ".repeat(m.length));
    if (/https?:\/\/[^'"\s]*[()]/.test(unquoted))
      errors.push(
        `probe ${p.id}: the URL carries an unencoded ( or ) — a bare paren is a shell syntax error; percent-encode them (%28/%29)`
      );
    if (/status(_in)?:/.test(p.expect ?? "") && /\bcurl\b/.test(p.command ?? "") && !/-w\s+(['"])(\\n)?%\{http_code\}\1/.test(p.command ?? ""))
      warnings.push(
        `probe ${p.id}: status/status_in compare the command's LAST stdout line — the command must emit the code itself (curl -s -o /dev/null -w '%{http_code}'; a plain curl -s puts the BODY there and the probe fails as got "{…}", want "200")`
      );
    if (/(127\.0\.0\.1|localhost):\d{4,5}/.test(p.command ?? ""))
      warnings.push(`probe ${p.id}: command hardcodes a port — use $PORT (injected per run from the repo's reserved pair)`);
  }
  return { errors, warnings };
}

/**
 * Dry-run the scenario gate: the same shape validation as opsScenarioSet
 * plus probe-token linting, with NO write. Deterministic runtime failures
 * (unknown tokens from space-split values, uncompilable regexes) reject;
 * the classic authoring traps (status:N whose command never emits the code,
 * hardcoded ports) warn. todos-api postmortem 2026-10-24: "a scenario
 * lint verb would have saved every blocked lap we had."
 */
export function opsScenarioLint(stateDir: string, slug: string, kind: "runtime" | "holdout", content: string) {
  const dir = repoCfgDir(stateDir, slug);
  if (!existsSync(join(dir, "config.json"))) throw new Error(`repo ${slug} is not onboarded`);
  JSON.parse(content);
  const warnings: string[] = [];
  const tmp = join(dir, `.${kind}.json.lint-${Date.now()}`);
  writeFileSync(tmp, content);
  let spec;
  try {
    spec = loadScenario(tmp);
  } catch (e: any) {
    throw new Error(`rejected ${kind}.json: ${e.message}`);
  } finally {
    rmSync(tmp, { force: true });
  }
  const { errors, warnings: w } = lintProbes(spec);
  if (errors.length > 0) throw new Error(errors.join("; "));
  warnings.push(...w);
  return { ok: true, slug, kind, warnings };
}

/**
 * Run the STORED scenario against a branch WITHOUT spending a lap — the
 * verifier's own test bench. Every verifier bug in the tic-tac-toe and
 * bi-ai-ui runs (2026-10-24/25) could only be validated by burning a full
 * lap, because nothing could execute a scenario outside the verify stage.
 * This runs the exact same runners the verify gate uses: host/compose modes
 * get a temp worktree of the branch; instabox gets a throwaway
 * `pdf-<slug>-scen-test` machine booted from the same snapshot, bootstrap-
 * cloned to the branch, and destroyed in the finally. Read-only for the
 * ledger; a receipt lands either way.
 */
export interface ProveGatesSurvivor {
  scenario: string;
  id: string;
  expect: string;
}

/**
 * prove-gates (archon-steal #2): audit the yardstick itself. Every probe in
 * the repo's scenarios is planted against a stub that answers 200
 * "gatecheck" to everything — the product-shaped lie. A probe whose full
 * expect grammar passes against that lie cannot tell a working product from
 * a broken one: a dead gate. Verdict is gates-dead only when NOTHING trips
 * (the harness as a whole is blind); probes that survive are surfaced by
 * name so the operator can tighten them (a status-only probe is weak, not
 * broken). Runs host-side against the reserved pair — needs the repo idle,
 * so it takes the repo lock and refuses otherwise (a concurrent lap's
 * scenario server would otherwise be reclaimed by the port strays).
 */
export interface DiscoveryItem {
  issue: number;
  attempt: number;
  title: string;
  claim: string;
  why: string;
  severity?: "major" | "minor";
  path: string;
}

/**
 * Discoveries (archon-steal #4): reviewers notice adjacent work that never
 * blocks a lap and was previously dropped. The reviewer lists up to ten
 * (prompt contract), tick persists one JSON per attempt, and this verb is
 * the publication gate: preview (default) lists everything deduped by
 * title; --file creates `[discovery] ...` GitHub issues, skipping titles
 * that already exist open. Discoveries are ordinary issues — no dependency
 * edges, claimable by the factory like any work.
 */
export async function opsDiscoveries(stateDir: string, slug: string, file: boolean) {
  const cfgDir = repoCfgDir(stateDir, slug);
  if (!existsSync(join(cfgDir, "config.json"))) throw new Error(`repo ${slug} is not onboarded`);
  const cfg = loadRepoConfig(join(cfgDir, "config.json"));
  const issuesDir = join(cfgDir, "issues");
  const found: DiscoveryItem[] = [];
  if (existsSync(issuesDir)) {
    for (const d of readdirSync(issuesDir)) {
      if (!/^\d+$/.test(d)) continue;
      const dir = join(issuesDir, d);
      for (const f of existsSync(dir) ? readdirSync(dir) : []) {
        if (!f.startsWith("discoveries-") || !f.endsWith(".json")) continue;
        const path = join(dir, f);
        try {
          const parsed = JSON.parse(readFileSync(path, "utf8"));
          for (const item of parsed.discoveries ?? []) {
            found.push({
              issue: Number(d),
              attempt: parsed.attempt ?? 0,
              title: String(item.title ?? ""),
              claim: String(item.claim ?? ""),
              why: String(item.why ?? ""),
              severity: item.severity === "minor" ? "minor" : "major",
              path,
            });
          }
        } catch {}
      }
    }
  }
  const seen = new Set<string>();
  const deduped = found.filter((d) => (d.title && !seen.has(d.title) ? (seen.add(d.title), true) : false));
  if (!file) return { slug, count: deduped.length, discoveries: deduped, filed: [] };
  const filed = await fileDiscoveries(stateDir, slug, new Gh(cfg.repo), deduped);
  receipt(stateDir, `discoveries ${slug}: filed ${filed.length} of ${deduped.length} harvested observation(s)`, slug);
  return { slug, count: deduped.length, discoveries: deduped, filed };
}

export { DISCOVERY_LABEL };

/**
 * The filing half of the discoveries gate, shared by the manual verb and the
 * tick's auto_file path: title-deduped `[discovery]` issues, labeled so the
 * class stays manageable (skip_labels can opt a repo out of working them),
 * with an acceptance nudge — a discovery arrives as a claim, and the plan
 * stage is what turns it into a verifiable change. Severity (major|minor,
 * from the reviewer's line; old sidecars default major) lands as a second
 * label: minor issues are how intake's roadmap-deferral recognizes them
 * (owner policy 2026-11-02 — minors wait until the PRD backlog drains).
 */
export async function fileDiscoveries(
  stateDir: string,
  slug: string,
  gh: GhApi,
  deduped: { issue: number; attempt: number; title: string; claim: string; why: string; severity?: "major" | "minor" }[],
  opts: { alsoSeen?: string[] } = {}
): Promise<{ issue: number; title: string }[]> {
  return fileFactoryIssues(
    stateDir,
    slug,
    gh,
    deduped.map((d) => ({
      title: `[discovery] ${d.title}`,
      body: [
        d.claim,
        "",
        `Why it matters: ${d.why}`,
        "",
        `Severity: ${d.severity === "minor" ? "minor — consistency/hygiene/polish; deferred until the PRD backlog drains (owner policy 2026-11-02)" : "major — a bug the current build's user can hit"}`,
        "",
        "Acceptance: the plan stage derives concrete acceptance from the claim above — demonstrate the resolved state, not just the absence of the old one. The repo's scenario gates must stay green and the review must judge the claim addressed.",
        "",
        `Harvested from review of issue #${d.issue} (attempt ${d.attempt}) — preview-gated filing, deduped by title.`,
      ].join("\n"),
      labels: d.severity === "minor" ? [DISCOVERY_LABEL, MINOR_LABEL] : [DISCOVERY_LABEL],
      labelDescriptions: {
        [MINOR_LABEL]: "minor discovery — deferred until the product backlog drains",
        [DISCOVERY_LABEL]: "harvested reviewer discovery (future-bug candidate)",
      },
    })),
    opts
  );
}

export async function opsProveGates(
  stateDir: string,
  slug: string
): Promise<{
  slug: string;
  verdict: "healthy" | "gates-dead";
  planted: number;
  tripped: number;
  survived: ProveGatesSurvivor[];
  scenarios: { name: string; planted: number; tripped: number }[];
}> {
  const cfgDir = repoCfgDir(stateDir, slug);
  if (!existsSync(join(cfgDir, "config.json"))) throw new Error(`repo ${slug} is not onboarded`);
  const cfg = loadRepoConfig(join(cfgDir, "config.json"));
  const files = ([
    ["runtime", cfg.scenario.runtime],
    ["holdout", cfg.scenario.holdout],
  ] as [string, string | undefined][]).filter((pair): pair is [string, string] => !!pair[1]);
  if (files.length === 0) throw new Error(`no scenarios configured for ${slug}`);
  if (!acquireRepoLock(stateDir, slug)) {
    throw new RepoBusyError(`a tick is live for ${slug} (repo lock held) — run prove-gates when the repo is idle`);
  }
  try {
    const STUB_START =
      `node -e 'require("node:http").createServer((q,s)=>{s.writeHead(200,{"content-type":"text/plain"});s.end("gatecheck")}).listen(Number(process.env.PORT),"127.0.0.1")'`;
    const survived: ProveGatesSurvivor[] = [];
    const perScenario: { name: string; planted: number; tripped: number }[] = [];
    let planted = 0;
    let tripped = 0;
    for (const [name, file] of files) {
      const spec = loadScenario(join(cfgDir, file));
      spec.port = resolveScenarioPort(spec, cfg.scenario.ports);
      spec.setup = "";
      spec.start = STUB_START;
      spec.readiness_path = "/";
      const scratch = join(cfgDir, "prove-gates", name);
      rmSync(scratch, { recursive: true, force: true });
      const result = await runScenario(spec, scratch, {
        readinessSeconds: Math.min(cfg.timeouts.readiness_seconds, 60),
        defaultProbeMs: cfg.timeouts.probe_ms,
        preClean: `pdf-${slug}-`,
        passEnv: cfg.env.pass_env,
        secrets: readDeclaredRepoSecrets(stateDir, cfg),
      });
      const expects = new Map(spec.probes.map((p) => [p.id, p.expect]));
      let sPlanted = 0;
      let sTripped = 0;
      for (const p of result.results) {
        sPlanted++;
        if (p.pass) {
          survived.push({ scenario: name, id: p.id, expect: expects.get(p.id) ?? "" });
        } else {
          sTripped++;
        }
      }
      planted += sPlanted;
      tripped += sTripped;
      perScenario.push({ name, planted: sPlanted, tripped: sTripped });
    }
    const verdict = planted > 0 && tripped === 0 ? "gates-dead" : "healthy";
    receipt(
      stateDir,
      `prove-gates ${slug}: ${verdict} — ${planted} probes planted against the gatecheck stub, ${tripped} tripped, ${survived.length} survived${survived.length ? ` (weak: ${survived.map((s) => `${s.scenario}/${s.id}`).join(", ")})` : ""}`,
      slug
    );
    return { slug, verdict, planted, tripped, survived, scenarios: perScenario };
  } finally {
    releaseRepoLock(stateDir, slug);
  }
}

/** Result of the verifier's test bench (scenario --test). `mode` lets the
 *  client warn when a machine-mode repo fell back to a VPS worktree. */
export interface ScenarioTestResult {
  slug: string;
  kind: string;
  branch: string;
  result: ScenarioResult;
  machine?: string;
  mode: string;
}

/** Serialize the test bench with ticks: it shares the source checkout, the
 *  reserved ports and (for instabox) the `pdf-<slug>-scen-test` machine, so
 *  it takes the repo lock exactly like prove-gates/acceptance. */
export async function opsScenarioTest(
  stateDir: string,
  slug: string,
  kind: "runtime" | "holdout",
  branch?: string
): Promise<ScenarioTestResult> {
  if (!acquireRepoLock(stateDir, slug))
    throw new RepoBusyError(`a tick is live for ${slug} (repo lock held) — run the scenario test when the repo is idle`);
  try {
    return await scenarioTestUnlocked(stateDir, slug, kind, branch);
  } finally {
    releaseRepoLock(stateDir, slug);
  }
}

async function scenarioTestUnlocked(
  stateDir: string,
  slug: string,
  kind: "runtime" | "holdout",
  branch?: string
): Promise<ScenarioTestResult> {
  const cfgDir = repoCfgDir(stateDir, slug);
  if (!existsSync(join(cfgDir, "config.json"))) throw new Error(`repo ${slug} is not onboarded`);
  const cfg = loadRepoConfig(join(cfgDir, "config.json"));
  const file = kind === "runtime" ? cfg.scenario.runtime : cfg.scenario.holdout;
  // join() throws a bare TypeError on undefined; say what is actually missing
  if (!file) throw new Error(`no ${kind} scenario configured for ${slug} (config scenario.${kind} is empty)`);
  const path = join(cfgDir, file);
  if (!existsSync(path)) throw new Error(`no ${kind} scenario for ${slug} — onboard templates or a validated upload would have written one`);
  const spec = loadScenario(path);
  spec.port = resolveScenarioPort(spec, cfg.scenario.ports);
  const target = branch ?? cfg.default_branch;

  if (cfg.env.mode === "instabox" && cfg.env.instabox) {
    const ib = InstaBox.fromEnv(cfg.env.instabox);
    const name = `pdf-${sanitizeMachinePart(slug)}-scen-test`;
    const marker = join(cfgDir, "scen-test.running");
    let snaps: Awaited<ReturnType<InstaBox["listSnapshots"]>> = [];
    try {
      snaps = await ib.listSnapshots();
    } catch {}
    const snap = snaps.find((s) => s.name === resolveSnapshotName(stateDir, cfg.env.instabox!.snapshot, "instabox"));
    const m = await ib.ensureRunning({
      name,
      templateId: snap ? undefined : cfg.env.instabox.template,
      snapshotId: snap?.id,
      metadata: { factory: "1", repo: cfg.repo, issue: "scen-test" },
    });
    writeFileSync(marker, JSON.stringify({ pid: process.pid, machine: name }) + "\n");
    let result: ScenarioResult;
    try {
      const tok = await ib.createSshToken(m.id, { name: "factory", ttlSeconds: 3600 });
      const conn = { host: tok.host, port: tok.port, user: tok.token };
      const envFile = buildMachineEnvFile(cfg, { gates: false, branch: target, base: cfg.default_branch }, undefined, stateDir);
      // from:"branch" — the bench tests the BRANCH's tree; laps' default
      // (branch-at-base) would leave a fresh machine on main's tree
      const boot = await machineBash(conn, envFile + "\n" + bootstrapScriptFor(cfg, target, { from: "branch" }), { timeoutMs: 10 * 60_000 });
      if (boot.code !== 0 || !boot.stdout.includes("BOOTSTRAP_OK")) {
        throw new Error(`test machine bootstrap failed (exit ${boot.code}): ${boot.stderr.trim().slice(0, 300) || boot.stdout.trim().slice(0, 300)}`);
      }
      result = await runScenarioInMachine(
        spec,
        { bash: (script, timeoutMs) => machineBash(conn, script, { timeoutMs: timeoutMs ?? 600000 }), repoDir: cfg.env.instabox!.repo_dir },
        {
          readinessSeconds: cfg.timeouts.readiness_seconds,
          defaultProbeMs: cfg.timeouts.probe_ms,
          key: `${slug}-scen-test`,
          reservedPorts: cfg.scenario.ports,
          secrets: readDeclaredRepoSecrets(stateDir, cfg),
        }
      );
    } finally {
      rmSync(marker, { force: true });
      try {
        await ib.deleteMachine(m.id);
      } catch (e: any) {
        receipt(stateDir, `scenario test machine ${name} delete failed (janitor will catch it): ${String(e.message).slice(0, 120)}`, slug);
      }
    }
    receipt(stateDir, `scenario ${kind} TEST vs ${target} (machine ${name}, destroyed): ${result.pass ? "ALL GREEN" : "FAILED"}`, slug);
    return { slug, kind, branch: target, result, machine: name, mode: cfg.env.mode };
  }

  // host / compose: temp worktree of the branch, same runners as the gate
  const src = await ensureSource(stateDir, cfg);
  const wt = mkdtempSync(join(tmpdir(), `pdfscen-${sanitizeMachinePart(slug)}-`));
  const scratch = wt + ".scratch";
  const add = await sh(["git", "-C", src, "worktree", "add", "--detach", wt, `origin/${target}`], { timeoutMs: 120000 });
  if (add.code !== 0) {
    await sh(["git", "-C", src, "worktree", "remove", "--force", wt], { timeoutMs: 60000 });
    throw new Error(`branch ${target} not testable: ${add.stderr.trim().slice(0, 200)}`);
  }
  try {
    const envBuild =
      cfg.env.mode === "compose"
        ? buildStageCmd(cfg, wt, stateDir, `pdf-${slug}-scen-test`, {
            extraEnv: { PORT: String(spec.port), WORKTREE: wt },
            publishPorts: true,
          })
        : undefined;
    const result = await runScenario(spec, scratch, {
      readinessSeconds: cfg.timeouts.readiness_seconds,
      defaultProbeMs: cfg.timeouts.probe_ms,
      worktree: wt,
      preClean: `pdf-${slug}-`,
      passEnv: cfg.env.pass_env,
      secrets: readDeclaredRepoSecrets(stateDir, cfg),
      wrap: envBuild
        ? { argvPrefix: envBuild.argvPrefix, cleanup: () => sh(envBuild.cleanup!, { timeoutMs: 20000 }) }
        : undefined,
    });
    receipt(stateDir, `scenario ${kind} TEST vs ${target} (host worktree): ${result.pass ? "ALL GREEN" : "FAILED"}`, slug);
    return { slug, kind, branch: target, result, mode: cfg.env.mode };
  } finally {
    await sh(["git", "-C", src, "worktree", "remove", "--force", wt], { timeoutMs: 120000 });
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Install/verify the HOST-side acceptance toolchain (docs/acceptance.md):
 *  Chromium, the `e2e` framework, agent-browser, penthera. host/compose
 *  repos run their browsers here; machine repos carry their own (bake).
 *  Idempotent; receipts the outcome. */
export async function opsHostTools(stateDir: string): Promise<{ ok: boolean; lines: string[] }> {
  receipt(stateDir, "host-tools: installing/verifying the browser + scanner toolchain");
  // the installer downloads and RUNS setup scripts (npm postinstall, apt):
  // it gets the agentEnv allowlist, never the service environment with the
  // factory's keys — sudo -n sanitizes its own env, and PATH/HOME (npm,
  // agent-browser) ride the allowlist base
  const res = await sh(["bash", "-c", hostToolsScript()], { env: agentEnv([], undefined, { always: false }), inheritEnv: false, timeoutMs: 90 * 60_000, killGroup: true });
  const lines = res.stdout.trim().split("\n").filter(Boolean);
  const ok = res.code === 0;
  receipt(stateDir, `host-tools: ${ok ? "OK" : `FAILED (exit ${res.code})`} — ${lines.filter((l) => /_OK|BROWSER|CHROME/.test(l)).join(", ") || "no capability lines"}`);
  try {
    writeFileSync(
      join(stateDir, "host-tools.json"),
      JSON.stringify({ at: new Date().toISOString(), ok, tail: lines.slice(-6) }, null, 2) + "\n"
    );
  } catch {}
  if (!ok) throw new Error(`host-tools failed (exit ${res.code}): ${(res.stderr || res.stdout).trim().slice(0, 500)}`);
  return { ok, lines };
}

/** Run the drain-time PRD acceptance walk on demand (manual runs bypass the
 *  daily cap but still need the stored PRD and a runtime scenario). Takes
 *  the repo lock like prove-gates: the walk shares the acceptance machine
 *  name, the scenario ports and the marker with a live tick, so the two
 *  must never overlap. */
export async function opsAcceptanceRun(stateDir: string, slug: string, opts: { force?: boolean } = {}): Promise<ReturnType<typeof runPrdAcceptance>> {
  const cfg = loadRepoConfig(join(repoCfgDir(stateDir, slug), "config.json"));
  if (!acquireRepoLock(stateDir, slug)) {
    throw new RepoBusyError(`a tick is live for ${slug} (repo lock held) — run the acceptance walk when the repo is idle`);
  }
  const ledger = new Ledger(join(stateDir, "factory.db"));
  try {
    return await runPrdAcceptance(cfg, {
      stateDir,
      gh: new Gh(cfg.repo),
      ledger,
      callStage: makeCallStage(cfg, stateDir),
      openMachine: (c, log) => openLapMachineFor(c, 0, log, 0, stateDir),
      log: (m) => receipt(stateDir, m, slug),
    }, { force: opts.force ?? true });
  } finally {
    ledger.db.close();
    releaseRepoLock(stateDir, slug);
  }
}

/** Run the penthera security scan against merged main on demand (the same
 *  runner the per-merge hook uses — findings file exactly as it files).
 *  Repo lock: the scan's worktree root is swept at start, so two concurrent
 *  scans (or a scan against a live tick's work) would trample each other. */
export async function opsSecurityScan(stateDir: string, slug: string): Promise<Awaited<ReturnType<typeof runSecurityScan>>> {
  const cfg = loadRepoConfig(join(repoCfgDir(stateDir, slug), "config.json"));
  if (!acquireRepoLock(stateDir, slug)) {
    throw new RepoBusyError(`a tick is live for ${slug} (repo lock held) — run the security scan when the repo is idle`);
  }
  try {
    return await runSecurityScan(cfg, new Gh(cfg.repo), { stateDir, atDrain: true });
  } finally {
    releaseRepoLock(stateDir, slug);
  }
}

const SLICER_TIMEOUT_MS = 900_000;

/**
 * The slicer needs no tools and no agent harness — a single chat completion
 * through the provider's OpenAI-compatible endpoint. It used to run through
 * `pi --mode json` like the stages, but that spawn shape parked pre-spawn
 * (futex, no child, unrecoverable by any timeout) nondeterministically.
 * Plain HTTP fails fast with the upstream error and retries cleanly.
 */
async function slice(prdText: string, cfg: RepoConfig, max: number): Promise<ReturnType<typeof parseSlicerOutput>> {
  const models = resolveModels(cfg, "plan");
  const providers = JSON.parse(readFileSync(modelsJsonPath(), "utf8")) as {
    providers: Record<string, { baseUrl: string; apiKey: string }>;
  };
  const provider = providers.providers[models.base.provider];
  if (!provider?.baseUrl) throw new Error(`slicer: provider ${models.base.provider} has no baseUrl in ~/.pi/agent/models.json`);
  // Two cliffs live below, both proven the hard way:
  // 1. non-streaming POSTs: the ClinePass pool hangs forever on big reasoning
  //    prompts (zero bytes, no error) while streaming the same request answers
  //    immediately — opencode never trips this because it always streams.
  // 2. Bun.fetch -> Bun.serve streaming POST (client and keyrouter are both
  //    Bun) deadlocks the same way, even though curl against the identical
  //    endpoint streams fine — so this call shells out to curl.
  const body = JSON.stringify({
    model: models.base.model,
    max_tokens: 16384,
    stream: true,
    // default-effort reasoning on these models can outburn max_tokens with
    // zero content deltas (the slicer prompt is big); low finishes in ~30s
    reasoning_effort: "low",
    messages: [
      { role: "system", content: "You decompose PRDs into build orders for an unattended software factory. Answer ONLY in the requested block format." },
      { role: "user", content: buildSlicerPrompt(prdText, max, { parallel: !!cfg.scheduling?.parallel, quality: cfg.quality, ui: cfg.ui }) },
    ],
  });
  const scratch = join(tmpdir(), "pdf-slicer");
  mkdirSync(scratch, { recursive: true });
  const bodyFile = join(scratch, `body-${Date.now()}.json`);
  const outFile = join(scratch, `raw-${Date.now()}.sse`);
  writeFileSync(bodyFile, body);
  try {
    const res = await sh(
      ["curl", "-sN", "--max-time", String(Math.floor(SLICER_TIMEOUT_MS / 1000)),
       "-X", "POST", `${provider.baseUrl}/chat/completions`,
       "-H", "content-type: application/json",
       "-H", `authorization: Bearer ${provider.apiKey}`,
       "--data-binary", `@${bodyFile}`, "-o", outFile],
      { timeoutMs: SLICER_TIMEOUT_MS + 15_000 }
    );
    if (res.code !== 0) throw new Error(`slicer curl exited ${res.code}`);
  } finally {
    try { rmSync(bodyFile); } catch {}
  }
  let text = "";
  for (const rawLine of readFileSync(outFile, "utf8").split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const ev = JSON.parse(payload) as any;
      // both the bare OpenAI shape and the pass pool's {"data":{...}} wrapper
      const delta = ev?.choices?.[0]?.delta?.content ?? ev?.data?.choices?.[0]?.delta?.content;
      if (typeof delta === "string" && delta) text += delta;
    } catch { /* keep-alive or split frame */ }
  }
  try { rmSync(outFile); } catch {}
  if (!text.trim()) throw new Error("slicer failed: empty streamed completion (check provider quota/max_tokens)");
  const parsed = parseSlicerOutput(text);
  if (parsed.length === 0) {
    // parse returned nothing — park the raw model output where the operator
    // (and the laptop agent) can read it instead of masking the failure
    // behind an undefined variable
    const rawPath = join(tmpdir(), `pdf-slicer-raw-${Date.now()}.txt`);
    try { writeFileSync(rawPath, text); } catch {}
    throw new Error(
      `slicer completed but 0 issues parsed from its output — raw saved to ${rawPath}; ` +
        `sharpen the PRD's deliverables or adjust models.plan in config`
    );
  }
  return parsed;
}

const CONFIG_PATCH_ALLOW = [
  "models", "env", "timeouts", "merge", "default_branch", "attempts", "skip_labels", "trusted_authors", "secrets", "secrets_stages", "pi", "discoveries", "limits",
  "scheduling", "acceptance", "quality", "ui",
];

function deepMerge(base: any, patch: any): any {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return patch;
  const out: any = { ...(typeof base === "object" && base !== null ? base : {}) };
  for (const [k, v] of Object.entries(patch)) out[k] = deepMerge(out[k], v);
  return out;
}

/** Roster validation for a models patch: definitive failures reject (an
 * unknown provider can never route — pi resolves providers through
 * models.json; a thinking level the model's map sends to null silently
 * runs with no reasoning), advisory gaps warn (a model id not listed under
 * a known provider may still be valid if the upstream accepts it). */
function modelRosterChecks(patch: any): { warnings: string[]; rosterMissing: boolean } {
  const warnings: string[] = [];
  const path = modelsJsonPath();
  if (!existsSync(path)) return { warnings, rosterMissing: true };
  const raw = JSON.parse(readFileSync(path, "utf8"));
  const providers: Record<string, any> = raw.providers ?? {};

  const check = (provider: string | undefined, model: string | undefined, thinking: string | undefined, where: string) => {
    if (!provider || !model) return;
    const p = providers[provider];
    if (!p)
      throw new Error(
        `models.${where}: provider "${provider}" is not in the factory's models.json (live roster: ${Object.keys(providers).join(", ")}) — pi routes providers through that file, so this can only fail at lap time`
      );
    const entry = (p.models ?? []).find((m: any) => m.id === model);
    if (!entry) {
      warnings.push(
        `models.${where}: model "${model}" is not listed under provider "${provider}" in the factory's roster — it may still work if the upstream accepts it, but nothing on this factory has run it (verify with one smoke lap)`
      );
      return;
    }
    if (thinking && entry.thinkingLevelMap) {
      const mapped = (entry.thinkingLevelMap as Record<string, unknown>)[thinking];
      if (mapped === null || mapped === undefined)
        throw new Error(
          `models.${where}: thinking "${thinking}" is not a supported level for ${provider}/${model}` +
            (mapped === null
              ? ` (the model's map sends it to null — laps would run with NO reasoning; supported: ${Object.entries(entry.thinkingLevelMap)
                .filter(([, v]) => v !== null)
                .map(([k]) => k)
                .join(",")})`
              : "")
        );
    }
  };

  for (const [stage, entry] of Object.entries<any>(patch.models ?? {})) {
    if (entry && typeof entry === "object" && !Array.isArray(entry))
      check(entry.provider, entry.model, entry.thinking, stage);
    for (const f of entry?.fallback ?? []) {
      let spec: ReturnType<typeof parseModelString>;
      try {
        spec = parseModelString(f);
      } catch {
        continue; // malformed fallback strings already reject in the shape checks
      }
      // NOT inside the try: a roster rejection here must propagate
      check(spec.provider, spec.model, spec.thinking, `${stage}.fallback`);
    }
  }
  return { warnings, rosterMissing: false };
}

/** Remote wizard support: deep-merge a patch into an onboarded repo's
 *  config.json. Keys outside the allowlist are refused — the patch may set
 *  models/env/merge knobs but never touches repo identity, scenario ports,
 *  or the onboarding itself. The merged result is re-validated by loadRepoConfig. */
export async function opsSetConfig(stateDir: string, slug: string, patch: any) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch))
    throw new Error("config patch must be a JSON object");
  const bad = Object.keys(patch).filter((k) => !CONFIG_PATCH_ALLOW.includes(k));
  if (bad.length > 0)
    throw new Error("config patch keys outside the allowlist (" + CONFIG_PATCH_ALLOW.join(", ") + "): " + bad.join(", "));
  // shape-validate models at WRITE time — the silent-broken shapes (dotted
  // strings, thinking suffixes inside the model id) passed this write-only
  // merge and cost a whole onboarding session (kvstore 2026-10-23)
  if (patch.discoveries !== undefined) {
    if (typeof patch.discoveries !== "object" || Array.isArray(patch.discoveries))
      throw new Error("config patch discoveries must be an object {auto_file?: boolean}");
    if (patch.discoveries.auto_file !== undefined && typeof patch.discoveries.auto_file !== "boolean")
      throw new Error("config patch discoveries.auto_file must be true or false");
  }
  // ui.enabled is an onboarding decision (does this repo get the UI router?),
  // so it is patchable like the other capability toggles — reject a non-object
  // or a truthy string at write time with the field named, same as discoveries
  if (patch.ui !== undefined) {
    if (typeof patch.ui !== "object" || patch.ui === null || Array.isArray(patch.ui))
      throw new Error("config patch ui must be an object {enabled?: boolean; enforce?: boolean; visual_gate?: boolean}");
    for (const k of ["enabled", "enforce", "visual_gate"] as const) {
      if (patch.ui[k] !== undefined && typeof patch.ui[k] !== "boolean")
        throw new Error(`config patch ui.${k} must be true or false`);
    }
  }
  // quality is the structure gate's policy object; a truthy string/array/123
  // would spread into numeric keys and silently leave the gate ON. null is the
  // dashboard's explicit "delete the block / reset to defaults" shape.
  if (patch.quality !== undefined && patch.quality !== null) {
    if (typeof patch.quality !== "object" || Array.isArray(patch.quality))
      throw new Error("config patch quality must be an object (or null to reset to defaults)");
  }
  if (patch.models && typeof patch.models === "object") {
    for (const [stage, entry] of Object.entries(patch.models)) {
      if (entry === null) continue;
      if (typeof entry !== "object" || Array.isArray(entry))
        throw new Error(
          `models.${stage} must be an object {provider, model, thinking?, fallback?} — ` +
            `a dotted string ("provider/model:thinking") is valid only in fallback arrays`
        );
      const model = (entry as any).model;
      if (model !== undefined && (typeof model !== "string" || model.includes(":")))
        throw new Error(
          `models.${stage}.model must be the bare model id (got ${JSON.stringify(model)}) — ` +
            `put the level in models.${stage}.thinking; the provider/model:thinking form belongs in fallback arrays`
        );
      if (((entry as any).provider !== undefined || model !== undefined) && !model)
        throw new Error(`models.${stage} must set both provider and model`);
      const fb = (entry as any).fallback;
      if (fb !== undefined) {
        if (!Array.isArray(fb))
          throw new Error(`models.${stage}.fallback must be an array of "provider/model[:thinking]" strings`);
        for (const f of fb)
          if (typeof f !== "string" || !/^[^\s]+\/[^\s]+(:\w+)?$/.test(f))
            throw new Error(
              `models.${stage}.fallback entries must be "provider/model[:thinking]" strings (got ${JSON.stringify(f)})`
            );
      }
    }
  }
  // roster-validate models against the factory's LIVE models.json (the same
  // file the machine lane ships): unknown providers and unsupported thinking
  // levels reject (both can only fail at lap time); unlisted model ids warn
  const { warnings: rosterWarnings, rosterMissing } =
    patch.models && typeof patch.models === "object" ? modelRosterChecks(patch) : { warnings: [], rosterMissing: false };
  const path = join(repoCfgDir(stateDir, slug), "config.json");
  if (!existsSync(path)) throw new Error("repo " + slug + " is not onboarded");
  const merged = deepMerge(JSON.parse(readFileSync(path, "utf8")), patch);
  // validate the merged result BEFORE it lands: the old write-then-validate
  // order answered the client with an error while the rejected value stayed
  // on disk — and the next fleet tick, which loads every repo's config,
  // crashed for every repo (a quoted "false" in pi.web was enough)
  try {
    parseRepoConfig(structuredClone(merged), path);
  } catch (e: any) {
    throw new Error(`config patch rejected, nothing written: ${e.message}`);
  }
  // write-then-rename: a tick re-reading configs mid-chain never sees a torn file
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmp, JSON.stringify(merged, null, 2) + "\n");
    mvSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  // config writes (models, env, timeouts) change lap inputs — blocked
  // issues get a fresh revive budget, same as scenario writes
  bumpInputsEpoch(stateDir, slug);
  return {
    config_path: path,
    config: merged,
    warnings: [
      ...rosterWarnings,
      ...(rosterMissing ? ["models roster unavailable (~/.pi/agent/models.json not found) — roster checks skipped"] : []),
      // Docker Cloud bills per sandbox-hour; an explicit 60-attempt ceiling
      // (the onboard default) is not a cloud-priced budget. Warn, never
      // override an operator's explicit value.
      ...(merged.env?.mode === "docker-cloud" && (merged.limits?.daily_attempts ?? 0) > 10
        ? [
            `docker-cloud bills per sandbox-hour ($0.14/h small): limits.daily_attempts is ${merged.limits?.daily_attempts} — set it to 10 or lower to bound the Docker credit spend`,
          ]
        : []),
    ],
  };
}

/** Read verb the config gate always needed: the EFFECTIVE config, not an
 *  echo — write-only state forced operators to probe by mutation and the
 *  probes wrote (kvstore postmortem 2026-10-24, lesson 7). */
export function opsGetConfig(stateDir: string, slug: string) {
  const path = join(repoCfgDir(stateDir, slug), "config.json");
  if (!existsSync(path)) throw new Error("repo " + slug + " is not onboarded");
  return { slug, config: loadRepoConfig(path) };
}

/** Same read need for scenarios: dump the stored verifier, don't re-derive
 *  it from validator behavior. */
export function opsGetScenario(stateDir: string, slug: string, kind: "runtime" | "holdout") {
  const path = join(repoCfgDir(stateDir, slug), `${kind}.json`);
  if (!existsSync(path)) throw new Error(`no ${kind} scenario for ${slug} (onboard templates or a validated upload would have written one)`);
  return { slug, kind, scenario: loadScenario(path) };
}

export async function opsBacklog(
  stateDir: string,
  slug: string,
  prdText: string,
  opts: { max?: number; dryRun?: boolean } = {}
) {
  const cfg: RepoConfig = loadRepoConfig(join(repoCfgDir(stateDir, slug), "config.json"));
  const gh = new Gh(cfg.repo);
  const sliced = await slice(prdText, cfg, opts.max ?? 40);
  // note: slice() throws if its output parses to zero issues (raw kept in
  // /tmp), so `sliced` always carries at least one build order here
  const existing = await gh.issueList("all", 500);
  const fresh = filterNew(sliced, existing.map((i) => i.title));
  const preview = fresh.map((s) => ({ title: s.title, depends: s.dependsOn }));
  // deps are indices into the slicer's own output — validate that graph
  // before anything is created: a self/forward/out-of-range dep used to
  // drop silently in the create loop below, losing the dependency and
  // letting the chain claim an issue before its prerequisite existed
  const graph = graphProblems(sliced);
  if (opts.dryRun) {
    return { sliced: sliced.length, existing: sliced.length - fresh.length, preview, created: null, graph_problems: graph };
  }
  if (graph.length > 0)
    throw new Error(
      `backlog graph invalid — refusing to create issues (re-slice, or sharpen the PRD's build order): ` +
        graph.join("; ")
    );
  const numbers: number[] = [];
  const created: { number: number; title: string }[] = [];
  for (const s of sliced) {
    const existingMatch = existing.find((e) => e.title.trim().toLowerCase() === s.title.trim().toLowerCase());
    let num: number;
    if (existingMatch) {
      num = existingMatch.number;
    } else {
      const dependsLine = s.dependsOn
        .map((d) => numbers[d - 1])
        .filter((d) => d !== undefined)
        .map((d) => `Depends on: #${d}`)
        .join("\n");
      const body = [s.body, dependsLine].filter(Boolean).join("\n\n");
      num = await gh.issueCreate(s.title, body);
    }
    numbers.push(num);
    created.push({ number: num, title: s.title });
  }
  // the PRD is the delivery contract the acceptance features check against
  // (docs/acceptance.md) — persist it beside the config, and bump the
  // generation so a stale acceptance PASS from the previous backlog can
  // never survive a re-slice
  const prdFile = prdPath(stateDir, slug);
  try {
    writeFileSync(prdFile, prdText.trimEnd() + "\n");
    const st = readAcceptanceState(stateDir, slug);
    writeAcceptanceState(stateDir, slug, { ...st, gen: st.gen + 1 });
    receipt(stateDir, `backlog: prd.md stored (acceptance generation ${st.gen + 1})`, slug);
  } catch (e) {
    // the backlog itself is done — a PRD write failure only degrades the
    // acceptance features, never the slice, but it must be visible
    receipt(stateDir, `backlog: could not store prd.md (acceptance checks will skip this repo): ${e instanceof Error ? e.message.slice(0, 200) : e}`, slug);
  }
  receipt(stateDir, `backlog: ${numbers.length} issues resolved for ${cfg.repo}`, slug);
  return { sliced: sliced.length, existing: sliced.length - fresh.length, preview, created };
}

/** Store or replace the PRD text without slicing a new backlog — the lever
 *  when the issues already exist (or a human maintains them) but the
 *  acceptance walk needs the current contract. Bumps the acceptance
 *  generation like a re-slice: a new contract invalidates a stale PASS. */
export function opsPrdSet(stateDir: string, slug: string, prdText: string): { path: string; gen: number } {
  const dir = repoCfgDir(stateDir, slug);
  if (!existsSync(join(dir, "config.json"))) throw new Error("repo " + slug + " is not onboarded");
  const text = prdText.trim();
  if (!text) throw new Error("prd text is empty — nothing to store");
  writeFileSync(prdPath(stateDir, slug), text + "\n");
  const st = readAcceptanceState(stateDir, slug);
  writeAcceptanceState(stateDir, slug, { ...st, gen: st.gen + 1 });
  receipt(stateDir, `prd stored (${text.length} chars, acceptance generation ${st.gen + 1})`, slug);
  return { path: prdPath(stateDir, slug), gen: st.gen + 1 };
}

/** Pause/resume a repo's lane on the tick wheel. A paused repo is skipped
 * whole — no claims, no revives — until unpause: the remote lever the wheel
 * lacked while a crash-looping repo ate every tick and its neighbors
 * starved (magpie postmortem 2026-10-25, incident 21). An in-flight lap
 * finishes; pause only stops NEW work. */
export function opsPause(stateDir: string, slug: string, paused: boolean) {
  const dir = repoCfgDir(stateDir, slug);
  if (!existsSync(join(dir, "config.json"))) throw new Error("repo " + slug + " is not onboarded");
  const flag = join(dir, "paused");
  if (paused) writeFileSync(flag, new Date().toISOString() + "\n", { mode: 0o644 });
  else rmSync(flag, { force: true });
  receipt(
    stateDir,
    paused ? `paused: ${slug} skips ticks until unpause (an in-flight lap, if any, finishes)` : `unpaused: ${slug} resumes on the next tick`,
    slug
  );
  return { slug, paused };
}

/** Read a repo's secrets readiness: declared names, which are set, which are
 *  missing. Values NEVER leave through this path — the 600-mode file is
 *  write-only from a client's point of view (upload a replacement to
 *  change it). */
export function opsSecretsGet(stateDir: string, slug: string) {
  const dir = repoCfgDir(stateDir, slug);
  if (!existsSync(join(dir, "config.json"))) throw new Error(`repo ${slug} is not onboarded`);
  const cfg = loadRepoConfig(join(dir, "config.json"));
  const s = secretsStatus(cfg, stateDir);
  return { slug, path: s.path, expected: s.expected, set: s.set, missing: s.missing };
}

/** Replace state/repos/<slug>/secrets.env from uploaded env-file text.
 *  Strict parse → atomic 600 write; the receipt and response name what
 *  changed in counts/names only, never values. */
export function opsSecretsSet(stateDir: string, slug: string, content: string) {
  const dir = repoCfgDir(stateDir, slug);
  if (!existsSync(join(dir, "config.json"))) throw new Error(`repo ${slug} is not onboarded`);
  const written = writeRepoSecrets(stateDir, slug, content);
  const cfg = loadRepoConfig(join(dir, "config.json"));
  const s = secretsStatus(cfg, stateDir);
  receipt(
    stateDir,
    `secrets.env updated for ${slug} (${written.names.length} vars${s.missing.length ? `; declared but still missing: ${s.missing.join(", ")}` : "; all declared names set"})`,
    slug
  );
  return { ok: true, path: written.path, vars: written.names.length, set: s.set, missing: s.missing };
}

/** Partial secrets update used by the dashboard form: set/replace and/or
 *  delete names without ever reading a value back. Preserves the file's
 *  comments and ordering; receipts carry names/counts only. */
export function opsSecretsPatch(stateDir: string, slug: string, patch: SecretsPatch) {
  const dir = repoCfgDir(stateDir, slug);
  if (!existsSync(join(dir, "config.json"))) throw new Error(`repo ${slug} is not onboarded`);
  const written = patchRepoSecrets(stateDir, slug, patch);
  const cfg = loadRepoConfig(join(dir, "config.json"));
  const s = secretsStatus(cfg, stateDir);
  receipt(
    stateDir,
    `secrets.env updated for ${slug} (${written.changed.length} set, ${written.deleted.length} deleted${s.missing.length ? `; declared but still missing: ${s.missing.join(", ")}` : "; all declared names set"})`,
    slug
  );
  return {
    ok: true,
    path: written.path,
    vars: written.names.length,
    changed: written.changed,
    deleted: written.deleted,
    set: s.set,
    missing: s.missing,
  };
}

export async function opsUnblock(stateDir: string, slug: string, issue: number, prune: boolean, force = false) {
  const cfg = loadRepoConfig(join(repoCfgDir(stateDir, slug), "config.json"));
  const ledger = new Ledger(join(stateDir, "factory.db"));
  const row = ledger.getIssue(cfg.repo, issue);
  if (!row) return { dropped: false, note: `#${issue} has no ledger row` };
  // guard: an in_progress row may be a LIVE lap — dropping it mid-flight
  // orphaned a working lap once (tic-tac-toe #10, 2026-10-24: pruned while
  // the implement stage was still running; the PR opened 36 seconds later;
  // survival was luck, not design). The next tick's reconcile cleans up
  // genuinely crashed laps by itself; --force is the verified-dead override.
  if (row.state === "in_progress" && !force) {
    let machine = "";
    if (cfg.env.mode === "instabox" && cfg.env.instabox) {
      try {
        // any generation of this issue's machine counts (-g<lapId> suffixes)
        const prefix = `pdf-${sanitizeMachinePart(slug)}-i${issue}`;
        const hit = (await InstaBox.fromEnv(cfg.env.instabox).listMachines()).find(
          (m) => (m.name ?? "") === prefix || new RegExp(`^${prefix}-g\\d+$`).test(m.name ?? "")
        );
        if (hit) machine = ` Its machine ${hit.name} still exists — the janitor reaps it after the row drops.`;
      } catch {}
    }
    return {
      dropped: false,
      issue,
      refused: "in_progress",
      note:
        `#${issue} is in_progress — a lap may be LIVE. A genuinely crashed lap reconciles automatically on the next tick. ` +
        `If you have verified it is dead (quiet session tail, no machine activity), re-run with --force.${machine}`,
    };
  }
  ledger.dropIssue(cfg.repo, issue);
  receipt(stateDir, `unblocked ${slug} #${issue} (ledger row dropped)`, slug);
  const out: Record<string, unknown> = { dropped: true, issue };
  if (prune) {
    const gh = new Gh(cfg.repo);
    if (row.pr) {
      try { await gh.prClose(row.pr); out.pr_closed = row.pr; } catch (e: any) { out.pr_close_error = e.message?.slice(0, 150); }
    }
    try {
      await removeWorktree(stateDir, cfg, issue, { deleteBranch: true });
      out.worktree = "removed";
    } catch (e: any) {
      out.worktree_error = e.message?.slice(0, 150);
    }
    try {
      await deleteRemoteBranch(stateDir, cfg, issue);
      out.remote_branch = "deleted";
    } catch (e: any) {
      out.remote_branch_error = e.message?.slice(0, 150);
    }
    // a pruned issue starts over: the next lap plans from scratch with no
    // repair findings (both files are renamed, kept for forensics)
    const retired = supersedeIssueFiles(stateDir, slug, issue, ["plan.md", "findings.md"]);
    if (retired.length > 0) out.retired = retired;
  }
  return out;
}

export async function opsCleanup(stateDir: string): Promise<string[]> {
  const log: string[] = [];
  const ledger = new Ledger(join(stateDir, "factory.db"));
  const reposDir = join(stateDir, "repos");
  if (existsSync(reposDir)) {
    for (const slug of readdirSync(reposDir)) {
      const cfgPath = join(reposDir, slug, "config.json");
      if (!existsSync(cfgPath)) continue;
      let cfg: RepoConfig;
      try {
        cfg = loadRepoConfig(cfgPath);
      } catch (e: any) {
        log.push(`skip ${slug}: ${e.message}`);
        continue;
      }
      const root = wtRoot(stateDir, slug);
      if (!existsSync(root)) continue;
      for (const wt of readdirSync(root)) {
        const m = wt.match(/^issue-(\d+)$/);
        if (!m) continue;
        const row = ledger.getIssue(cfg.repo, Number(m[1]));
        if (row?.state === "blocked" || !row) {
          for (const d of ["node_modules", ".venv", "venv", "dist", "build", "target", "__pycache__"]) {
            const p = join(root, wt, d);
            if (existsSync(p)) {
              execSync(`rm -rf ${JSON.stringify(p)}`);
              log.push(`pruned ${p}`);
            }
          }
        }
      }
    }
  }
  try {
    const ps = execSync("ps -eo pid,etimes,args --sort=pid", { encoding: "utf8" });
    for (const line of ps.split("\n").slice(1)) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
      if (!m || !/--mode\s+json/.test(m[3])) continue;
      if (Number(m[2]) < 7200) continue;
      try {
        process.kill(Number(m[1]), "SIGKILL");
        log.push(`killed stale pi worker pid=${m[1]} (alive ${Math.round(Number(m[2]) / 3600)}h)`);
      } catch {}
    }
  } catch {}

  // machine janitor (every machine mode) — guarded: a LIVE lap's machine must
  // never be reaped (its clone is the worktree), so only machines whose issue
  // has no in_progress ledger row are deleted
  try {
    const reaped = await reapOrphanMachines(stateDir, ledger, (m) => log.push(m));
    if (reaped === 0) log.push("no orphaned lap machines");
  } catch (e: any) {
    log.push(`machine cleanup skipped: ${e.message?.slice(0, 150)}`);
  }
  log.push("cleanup pass complete");
  receipt(stateDir, "cleanup pass complete");
  return log;
}

/**
 * Lap-machine janitor, all machine lanes: pdf-* machines are per-lap
 * disposables, but a live lap's machine must survive (its clone IS the
 * worktree). A machine is an orphan unless its issue's ledger row is
 * in_progress — merged/blocked/no-row machines (crashed laps, phantom
 * platform records, de-onboarded repos) get deleted. Runs at every tick's
 * tail and inside `cleanup`. The `*Client` fields are test seams.
 */
export async function reapOrphanMachines(
  stateDir: string,
  ledger: Pick<Ledger, "getIssue">,
  log: (m: string) => void,
  opts: { boxdClient?: any; daytonaClient?: any; e2bClient?: any; instavmClient?: any; dockerCloudClient?: any } = {}
): Promise<number> {
  const reposDir = join(stateDir, "repos");
  if (!existsSync(reposDir)) return 0;
  const instaboxBySlug = new Map<string, RepoConfig>();
  const boxdBySlug = new Map<string, RepoConfig>();
  const daytonaBySlug = new Map<string, RepoConfig>();
  const e2bBySlug = new Map<string, RepoConfig>();
  const instavmBySlug = new Map<string, RepoConfig>();
  const dockerCloudBySlug = new Map<string, RepoConfig>();
  let instaboxClientCfg: RepoConfig | null = null;
  for (const slug of readdirSync(reposDir)) {
    const cfgPath = join(reposDir, slug, "config.json");
    if (!existsSync(cfgPath)) continue;
    try {
      const cfg = loadRepoConfig(cfgPath);
      // keyed by the SANITIZED slug, the form machineNameFor writes into
      // every machine name: a raw key would miss a slug that sanitizes
      // differently and file its live machines under "unknown repo".
      // A machine-mode repo is known on EVERY platform: a spill-over lap
      // (scheduling.spill_over) may run on any of them, and bucketing by
      // env.mode alone reaped a spilled box mid-lap as "unknown repo".
      const key = sanitizeMachinePart(cfg.slug);
      if (isMachineMode(cfg.env.mode)) {
        if (cfg.env.instabox) instaboxBySlug.set(key, cfg);
        boxdBySlug.set(key, cfg);
        daytonaBySlug.set(key, cfg);
        e2bBySlug.set(key, cfg);
        instavmBySlug.set(key, cfg);
        dockerCloudBySlug.set(key, cfg);
      }
      if (cfg.env.mode === "instabox" && cfg.env.instabox) instaboxClientCfg ??= cfg;
    } catch {}
  }
  let reaped = 0;
  // a lane runs only where some repo lives: instabox when an instabox-mode
  // repo exists (its block names the API); each other pool when one of its
  // repos lives there or a repo may spill to it
  const anyOf = (m: Map<string, RepoConfig>, pool: string) =>
    [...m.values()].some((c) => c.env.mode === pool || c.scheduling?.spill_over);
  const anyInstabox = !!instaboxClientCfg || anyOf(instaboxBySlug, "instabox");
  if (anyInstabox && instaboxBySlug.size > 0)
    reaped += await reapInstaboxMachines(stateDir, ledger, log, instaboxBySlug, instaboxClientCfg ?? instaboxBySlug.values().next().value!);
  if (anyOf(boxdBySlug, "boxd")) reaped += await reapBoxdMachines(stateDir, ledger, log, boxdBySlug, opts.boxdClient);
  if (anyOf(daytonaBySlug, "daytona")) reaped += await reapDaytonaMachines(stateDir, ledger, log, daytonaBySlug, opts.daytonaClient);
  if (anyOf(e2bBySlug, "e2b")) reaped += await reapE2bMachines(stateDir, ledger, log, e2bBySlug, opts.e2bClient);
  if (anyOf(instavmBySlug, "instavm")) reaped += await reapInstavmMachines(stateDir, ledger, log, instavmBySlug, opts.instavmClient);
  if (anyOf(dockerCloudBySlug, "docker-cloud"))
    reaped += await reapDockerCloudSandboxes(stateDir, ledger, log, dockerCloudBySlug, opts.dockerCloudClient);
  return reaped;
}

/**
 * The acceptance-walk carve-out: `pdf-<slug>-i0[-g<n>]` machines belong to no
 * lap (issue 0) — they are protected ONLY by their walker's marker (a live
 * pid), the same discipline as the scen-test lane. A dead pid or missing
 * marker means the walk crashed and the machine is a quota-eating stray.
 */
export function acceptanceMachineLive(stateDir: string, name: string): boolean {
  const m = /^pdf-(.+)-i0(?:-g\d+)?$/.exec(name ?? "");
  if (!m) return false;
  try {
    const marker = JSON.parse(readFileSync(join(stateDir, "repos", m[1], "acceptance.running"), "utf8"));
    if (typeof marker.pid === "number") {
      try {
        process.kill(marker.pid, 0);
        return true; // the walker's tick process is alive
      } catch {}
    }
  } catch {}
  return false;
}

/**
 * boxd lane of the janitor (the lane shipped without one, so a lap killed
 * mid-flight left its box running until someone deleted it by hand). Only
 * machines carrying the factory=1 label every lap machine is created with are
 * considered — nothing else in the org is ever touched — and the live-lap
 * guard reads the box's own repo label too, so a repo whose config is
 * unreadable right now still keeps its in-flight box.
 */
async function reapBoxdMachines(
  stateDir: string,
  ledger: Pick<Ledger, "getIssue">,
  log: (m: string) => void,
  boxdBySlug: Map<string, RepoConfig>,
  client?: any
): Promise<number> {
  let c = client;
  if (!c) {
    try {
      c = boxdClientFromEnv();
    } catch (e: any) {
      log(`boxd janitor skipped: ${String(e?.message ?? e).slice(0, 150)}`);
      return 0;
    }
  }
  let reaped = 0;
  try {
    let machines: any[];
    try {
      const list = await c.machines.list({ region: "all", labels: { factory: "1" } });
      machines = Array.isArray(list) ? list : (list?.machines ?? []);
    } catch (e: any) {
      log(`boxd janitor skipped: ${String(e?.message ?? e).slice(0, 150)}`);
      return 0;
    }
    for (const m of machines) {
      const hit = MACHINE_NAME_RE.exec(m.name ?? "");
      if (!hit || m.labels?.factory !== "1") continue;
      if (acceptanceMachineLive(stateDir, m.name ?? "")) continue; // a live acceptance walk (issue 0 + marker)
      const repo = boxdBySlug.get(hit[1])?.repo ?? m.labels?.repo;
      const row = repo ? ledger.getIssue(repo, Number(hit[2])) : null;
      if (row && row.state === "in_progress") continue; // a lap is live in it
      try {
        await c.machines.delete(m.id, m.region ? { region: m.region } : undefined);
        reaped++;
        log(`janitor deleted boxd machine ${m.name} (${row?.state ?? (repo ? "no ledger row" : "unknown repo")})`);
      } catch (e: any) {
        log(`janitor could not delete boxd machine ${m.name}: ${String(e?.message ?? e).slice(0, 120)}`);
      }
    }
  } finally {
    if (!client) await c.close?.().catch(() => {}); // only the client this pass opened
  }
  return reaped;
}

/**
 * Daytona lane of the janitor: sandboxes carrying the factory=1 label every
 * lap sandbox is created with are considered; the live-lap guard reads the
 * repo label. A Sandbox object from the SDK's list iterator carries id/name.
 */
async function reapDaytonaMachines(
  stateDir: string,
  ledger: Pick<Ledger, "getIssue">,
  log: (m: string) => void,
  daytonaBySlug: Map<string, RepoConfig>,
  client?: any
): Promise<number> {
  let c = client;
  if (!c) {
    try {
      c = daytonaClientFromEnv();
    } catch (e: any) {
      log(`daytona janitor skipped: ${String(e?.message ?? e).slice(0, 150)}`);
      return 0;
    }
  }
  let reaped = 0;
  try {
    const found: any[] = [];
    for await (const m of c.list({ labels: { factory: "1" } })) found.push(m);
    for (const m of found) {
      const hit = MACHINE_NAME_RE.exec(m.name ?? "");
      if (!hit || (m as any).labels?.factory !== "1") continue;
      if (acceptanceMachineLive(stateDir, m.name ?? "")) continue; // a live acceptance walk (issue 0 + marker)
      const repo = daytonaBySlug.get(hit[1])?.repo ?? (m as any).labels?.repo;
      const row = repo ? ledger.getIssue(repo, Number(hit[2])) : null;
      if (row && row.state === "in_progress") continue; // a lap is live in it
      try {
        await c.delete(m);
        reaped++;
        log(`janitor deleted daytona sandbox ${m.name} (${row?.state ?? (repo ? "no ledger row" : "unknown repo")})`);
      } catch (e: any) {
        log(`janitor could not delete daytona sandbox ${m.name}: ${String(e.message).slice(0, 120)}`);
      }
    }
  } catch (e: any) {
    log(`daytona janitor skipped: ${String(e?.message ?? e).slice(0, 150)}`);
  }
  return reaped;
}

/**
 * E2B lane of the janitor: sandboxes carrying the factory=1 metadata every
 * lap sandbox is created with; the live-lap guard reads the repo metadata.
 */
async function reapE2bMachines(
  stateDir: string,
  ledger: Pick<Ledger, "getIssue">,
  log: (m: string) => void,
  e2bBySlug: Map<string, RepoConfig>,
  client?: any
): Promise<number> {
  let c = client;
  if (!c) {
    try {
      c = e2bFromEnv();
    } catch (e: any) {
      log(`e2b janitor skipped: ${String(e?.message ?? e).slice(0, 150)}`);
      return 0;
    }
  }
  let reaped = 0;
  try {
    const all = await c.list();
    for (const m of all) {
      const name = (m as any).metadata?.name;
      const hit = MACHINE_NAME_RE.exec(name ?? "");
      if (acceptanceMachineLive(stateDir, name ?? "")) continue; // a live acceptance walk (issue 0 + marker)
      if (!hit || (m as any).metadata?.factory !== "1") continue;
      const repo = e2bBySlug.get(hit[1])?.repo ?? (m as any).metadata?.repo;
      const row = repo ? ledger.getIssue(repo, Number(hit[2])) : null;
      if (row && row.state === "in_progress") continue; // a lap is live in it
      try {
        await c.kill(m.sandboxId);
        reaped++;
        log(`janitor deleted e2b sandbox ${name} (${row?.state ?? (repo ? "no ledger row" : "unknown repo")})`);
      } catch (e: any) {
        log(`janitor could not delete e2b sandbox ${name}: ${String(e.message).slice(0, 120)}`);
      }
    }
  } catch (e: any) {
    log(`e2b janitor skipped: ${String(e?.message ?? e).slice(0, 150)}`);
  }
  return reaped;
}

/**
 * InstaVM lane of the janitor: VMs carrying the factory=1 metadata every lap
 * VM is created with; the live-lap guard reads the repo metadata.
 */
async function reapInstavmMachines(
  stateDir: string,
  ledger: Pick<Ledger, "getIssue">,
  log: (m: string) => void,
  instavmBySlug: Map<string, RepoConfig>,
  client?: any
): Promise<number> {
  let c = client;
  if (!c) {
    try {
      c = instavmClientFromEnv();
    } catch (e: any) {
      log(`instavm janitor skipped: ${String(e?.message ?? e).slice(0, 150)}`);
      return 0;
    }
  }
  let reaped = 0;
  try {
    const all = await c.listVms();
    for (const m of all) {
      const name = m?.metadata?.name;
      const hit = MACHINE_NAME_RE.exec(name ?? "");
      if (acceptanceMachineLive(stateDir, name ?? "")) continue; // a live acceptance walk (issue 0 + marker)
      if (!hit || m?.metadata?.factory !== "1") continue;
      const repo = instavmBySlug.get(hit[1])?.repo ?? m?.metadata?.repo;
      const row = repo ? ledger.getIssue(repo, Number(hit[2])) : null;
      if (row && row.state === "in_progress") continue; // a lap is live in it
      try {
        await c.deleteVm(String(m.vm_id ?? m.id));
        reaped++;
        log(`janitor deleted instavm VM ${name} (${row?.state ?? (repo ? "no ledger row" : "unknown repo")})`);
      } catch (e: any) {
        log(`janitor could not delete instavm VM ${name}: ${String(e.message).slice(0, 120)}`);
      }
    }
  } catch (e: any) {
    log(`instavm janitor skipped: ${String(e?.message ?? e).slice(0, 150)}`);
  }
  return reaped;
}

/**
 * docker-cloud lane of the janitor: only `pdf-*` display names are ever
 * considered (the Docker account may hold operator sandboxes too), the
 * live-lap guard reads the ledger, and a live acceptance walk's issue-0
 * sandbox is protected by its marker. A deleted sandbox is not billed;
 * a surviving one is, so this lane runs on every tick tail and cleanup.
 */
async function reapDockerCloudSandboxes(
  stateDir: string,
  ledger: Pick<Ledger, "getIssue">,
  log: (m: string) => void,
  bySlug: Map<string, RepoConfig>,
  client?: any
): Promise<number> {
  let c = client;
  if (!c) {
    try {
      c = dockerCloudFromEnv();
    } catch (e: any) {
      log(`docker-cloud janitor skipped: ${String(e?.message ?? e).slice(0, 150)}`);
      return 0;
    }
  }
  let reaped = 0;
  try {
    const all = await c.listSandboxes();
    for (const s of all) {
      const name = s?.displayName ?? "";
      const hit = MACHINE_NAME_RE.exec(name);
      if (!hit) continue; // never touch a non-factory sandbox
      if (acceptanceMachineLive(stateDir, name)) continue; // a live acceptance walk (issue 0 + marker)
      const repo = bySlug.get(hit[1])?.repo ?? s?.core?.labels?.repo;
      const row = repo ? ledger.getIssue(repo, Number(hit[2])) : null;
      if (row && row.state === "in_progress") continue; // a lap is live in it
      try {
        await s.delete({ force: true }, { timeoutMs: 60_000 });
        if (s.waitUntilDeleted) await s.waitUntilDeleted({ timeoutMs: 60_000 }).catch(() => {});
        reaped++;
        log(`janitor deleted docker-cloud sandbox ${name} (${row?.state ?? (repo ? "no ledger row" : "unknown repo")})`);
      } catch (e: any) {
        log(`janitor could not delete docker-cloud sandbox ${name}: ${String(e?.message ?? e).slice(0, 120)}`);
      }
    }
  } catch (e: any) {
    log(`docker-cloud janitor skipped: ${String(e?.message ?? e).slice(0, 150)}`);
  } finally {
    await c.close?.().catch(() => {});
  }
  return reaped;
}

async function reapInstaboxMachines(
  stateDir: string,
  ledger: Pick<Ledger, "getIssue">,
  log: (m: string) => void,
  instaboxBySlug: Map<string, RepoConfig>,
  clientCfg: RepoConfig
): Promise<number> {
  const ib = InstaBox.fromEnv(clientCfg.env.instabox!);
  let machines;
  try {
    machines = await ib.listMachines();
  } catch (e: any) {
    log(`instabox janitor skipped: ${e.message?.slice(0, 150)}`);
    return 0;
  }
  let reaped = 0;
  for (const m of machines) {
    const hit = MACHINE_NAME_RE.exec(m.name ?? "");
    const testHit = /^pdf-(.+)-scen-test$/.exec(m.name ?? "");
    if (!hit && !testHit) continue;
    if (acceptanceMachineLive(stateDir, m.name ?? "")) continue; // a live acceptance walk (issue 0 + marker)
    const slugOf = (hit ?? testHit)![1];
    if (testHit) {
      // a scenario-test machine belongs to no lap — it is protected ONLY by
      // its runner's marker (pid + name); a dead pid or missing marker
      // means the test crashed and the box is quota-eating stray
      const markerPath = join(stateDir, "repos", slugOf, "scen-test.running");
      try {
        const marker = JSON.parse(readFileSync(markerPath, "utf8"));
        if (marker.machine === m.name && typeof marker.pid === "number") {
          try { process.kill(marker.pid, 0); continue; } catch {} // runner still alive
        }
      } catch {}
      try {
        await ib.deleteMachine(m.id);
        reaped++;
        log(`janitor deleted stray scenario-test machine ${m.name}`);
      } catch (e: any) {
        log(`janitor could not delete ${m.name}: ${e.message?.slice(0, 120)}`);
      }
      continue;
    }
    const cfg = instaboxBySlug.get(slugOf);
    if (cfg) {
      const row = ledger.getIssue(cfg.repo, Number(hit![2]));
      if (row && row.state === "in_progress") continue; // a lap is live in it
      try {
        await ib.deleteMachine(m.id);
        reaped++;
        log(`janitor deleted instabox machine ${m.name} (${row?.state ?? "no ledger row"})`);
      } catch (e: any) {
        log(`janitor could not delete ${m.name}: ${e.message?.slice(0, 120)}`);
      }
    } else {
      // unknown slug (repo de-onboarded or switched off machine mode) — the
      // machine can't belong to any live lap we know; reap it
      try {
        await ib.deleteMachine(m.id);
        reaped++;
        log(`janitor deleted instabox machine ${m.name} (unknown repo)`);
      } catch (e: any) {
        log(`janitor could not delete ${m.name}: ${e.message?.slice(0, 120)}`);
      }
    }
  }
  return reaped;
}
