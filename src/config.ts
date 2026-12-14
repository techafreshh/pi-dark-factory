import { readFileSync } from "node:fs";
import { MACHINE_MODES, SECURITY_SEVERITIES, isMachineMode, type ModelEntry, type ModelSpec, type RepoConfig, type StageModels } from "./types";
import { SECRET_NAME_RE, isReservedSecretName } from "./secrets";
import { DEFAULT_QUALITY } from "./structure";

const DEFAULTS = {
  attempts: 3,
  // ci_grace_seconds: the reporting window for ["*"] on a repo that has
  // ACTIVE workflows. 10 min absorbs a slow Actions runner queue; a repo with
  // no active workflows is not gated at all, so this costs CI-less repos
  // nothing.
  merge: { method: "squash" as const, required_checks: [] as string[], ci_grace_seconds: 600, delete_branch: true },
  timeouts: { stage_minutes: 60, checks_minutes: 30, readiness_seconds: 120, probe_ms: 10000 },
  // default ON (2026-11-03): the settled fleet policy is auto-filing, and a
  // false default made every fresh onboard silently miss it — the flag had to
  // be re-flipped by hand per repo (jetpack/night-street-racer/sigkill on
  // 2026-10-31, scrabble/lvl-devil/together on 2026-11-03: harvests parked in
  // sidecars nobody filed). A repo that wants quiet discoveries opts OUT with
  // {"discoveries":{"auto_file":false}} — explicit beats absent.
  discoveries: { auto_file: true },
  // the pi-skills/ui router ships to every lap for the same reason auto_file
  // is ON — per-repo opt-out is an explicit {"ui":{"enabled":false}} patch.
  // enforce + visual_gate are the deterministic UI contract and screenshot
  // review gates (docs/ui-quality.md); both default ON so a fresh repo gets
  // a real UI system from lap one.
  ui: { enabled: true, enforce: true, visual_gate: true },
  // implement attempts per repo per UTC day. 60 sits above every repo-day of
  // the three weeks to 2026-11-09 (median 12, p90 34) except the three of the
  // 2026-11-02 discovery storm (67-73), which the owner later reined in
  limits: { daily_attempts: 60, daily_cost_usd: 0 },
  // serial, normal priority, own platform only: parallel mode and spill-over
  // are opt-in per repo (docs/parallel-mode.md)
  scheduling: { priority: "normal" as const, spill_over: false, parallel: false, max_lanes: 3 },
  // PRD-delivery acceptance (docs/acceptance.md): the e2e gate is ON by
  // default — it skips safely until a suite exists (the first PRD walk
  // authors one), so a fresh repo pays nothing, and a repo that HAS a suite
  // gets it enforced without an opt-in. prd_check (an agent walk that spends
  // tokens) and security (files issues) stay opt-in; an autonomous factory
  // must not start spending acceptance tokens or filing findings because a
  // config was half-written. The caps are shared defaults so a repo relying
  // on e2e (or enabling prd_check) without tuning them is still bounded. security_public
  // defaults TRUE (operator call, 2026-11-16): penthera findings are visible
  // on public repos too; a repo that treats its tracker as sensitive opts OUT
  // with an explicit false.
  acceptance: {
    e2e: true,
    prd_check: false,
    security: false,
    security_public: true,
    severity_floor: "medium" as const,
    e2e_minutes: 10,
    prd_minutes: 25,
    // success-tour screenshots (evidence only, never a gate): on by default
    // because a green lap with no picture proves less to a reviewer than one
    // with the product's key routes visible
    screens: true,
    screens_max: 8,
    screens_mobile: false,
    screens_full_page: true,
  },
  // deterministic structure gate (docs/code-quality.md): ON by default so a
  // fresh repo gets the ratchet from its first lap. The numbers are the
  // fleet policy; a repo overrides them through the quality block. A legacy
  // repo that cannot be gated yet opts out explicitly (enabled:false).
  quality: DEFAULT_QUALITY,
  skip_labels: [] as string[],
  env: {
    mode: "host" as const,
    compose_file: "docker-compose.yml",
    service: "worker",
    image: "ubuntu:24.04",
    pass_env: [
      "OPENROUTER_API_KEY",
      "ANTHROPIC_API_KEY",
      "ZAI_API_KEY",
      "DEEPSEEK_API_KEY",
      "GITHUB_TOKEN",
      // TinyFish web grounding (the pdf-tinyfish pi extension reads this in
      // every mode: host env, compose -e flags, instabox stage env.sh)
      "TINYFISH_API_KEY",
    ],
    instabox: {
      api_base: "https://api.instabox.sh",
      api_key_env: "INSTABOX_API_KEY",
      // the current default template carries node/python/go/rust/java/bun/
      // docker/gh/chrome (the old "basic" is no longer in the template list)
      template: "agent-browser",
      snapshot: "",
      repo_dir: "/data/repo",
      bake: "",
    },
    boxd: {
      repo_dir: "/home/boxd/repo",
      snapshot: "factory-base-boxd-r1",
      bake: "",
    },
    daytona: {
      repo_dir: "/home/daytona/repo",
      snapshot: "",
      bake: "",
    },
    e2b: {
      repo_dir: "/home/user/repo",
      snapshot: "",
      bake: "",
    },
    instavm: {
      repo_dir: "/app/repo",
      snapshot: "",
      bake: "",
      api_base: "https://api.instavm.io",
    },
    docker_cloud: {
      repo_dir: "/home/agent/workspace/repo",
      // the token resolves through state/base-snapshot.json; an un-baked
      // install fails at lap time with the exact `foreman base bake` command
      // (booting the bare shell kit would have no pi and fail every stage)
      snapshot: "shared-base",
      bake: "",
      // long enough for a slow stage plus repair rounds; the service deletes
      // the sandbox when it lapses, so a wedged lap never bills forever
      ttl_minutes: 120,
    },
  },
  pi: {
    binary: "pi",
    tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
    plan_tools: ["read", "bash", "grep", "find", "ls"],
    extra_args: [] as string[],
    // web-grounding tools ON for every stage by default (web_search/web_fetch,
    // read-only); a repo opts out via config patch {"pi":{"web":{...}}}
    web: { search: true, fetch: true },
  },
};

export function parseModelString(s: string): ModelSpec {
  const [id, thinking] = s.split(":");
  const slash = id.indexOf("/");
  if (slash <= 0 || slash === id.length - 1) {
    throw new Error(`bad model string "${s}" — expected provider/model[:thinking]`);
  }
  return {
    provider: id.slice(0, slash),
    model: id.slice(slash + 1),
    ...(thinking ? { thinking } : {}),
  };
}

function baseSpec(entry: ModelEntry, where: string): ModelSpec {
  if (!entry.provider || typeof entry.model !== "string" || !entry.model) {
    throw new Error(
      `models.${where} must define provider and model as an OBJECT {provider, model, thinking?, fallback?} — ` +
        `stage entries inherit from models.default, and a dotted string ("provider/model:thinking") belongs in fallback arrays only`
    );
  }
  // normalize a thinking level baked into the model field ("acme/glm:high"):
  // the raw string goes onto the wire as the model id, so a suffix silently
  // produced an invalid-model failure at the provider (kvstore onboarding
  // 2026-10-23 — the slicer showed it as "empty streamed completion")
  let model = entry.model;
  let thinking = entry.thinking;
  const baked = model.match(/^(.+):(\w+)$/);
  if (baked && /^(low|medium|high|max|xhigh)$/i.test(baked[2])) {
    model = baked[1];
    thinking = thinking ?? baked[2].toLowerCase();
  }
  return {
    provider: entry.provider,
    model,
    ...(thinking ? { thinking } : {}),
  };
}

/** A stage entry overrides the default entry; unspecified fields inherit. */
export function resolveModels(cfg: RepoConfig, stage: string): StageModels {
  // dotted-string entries degrade silently through the spread ({...string}
  // only sets index keys) — reject them with the object-form hint instead
  const entry = (cfg.models as any)[stage];
  if (entry !== undefined && (typeof entry !== "object" || Array.isArray(entry)))
    throw new Error(
      `models.${stage} must be an object {provider, model, thinking?, fallback?} — ` +
        `a dotted string ("provider/model:thinking") is valid only in fallback arrays`
    );
  if (typeof (cfg.models as any).default === "string")
    throw new Error(
      `models.default must be an object {provider, model, thinking?, fallback?} — ` +
        `a dotted string ("provider/model:thinking") is valid only in fallback arrays`
    );
  const merged: ModelEntry = { ...cfg.models.default, ...cfg.models[stage] };
  const base = baseSpec(merged, stage);
  const fallback = (merged.fallback ?? []).map(parseModelString);
  return { base, fallback };
}

export function loadRepoConfig(path: string): RepoConfig {
  return parseRepoConfig(JSON.parse(readFileSync(path, "utf8")), path);
}

/** Defaults + validation over a raw config object — the exact checks
 *  loadRepoConfig runs on a file, callable BEFORE anything is written (the
 *  config patch path validates its merged result here first). */
export function parseRepoConfig(raw: any, where: string): RepoConfig {
  if (!raw.repo || !/^[^/\s]+\/[^/\s]+$/.test(raw.repo)) {
    throw new Error(`config at ${where}: "repo" must be owner/name`);
  }
  // quality is a policy object, not a truthy string: a typo'd "false"/[]/123
  // must not silently fall back to the gate defaults (the write-time contract
  // is fail-fast, same as ui/discoveries). null = reset to defaults, which is
  // how the dashboard's deep-diff deletes the block.
  if (raw.quality !== undefined && raw.quality !== null && (typeof raw.quality !== "object" || Array.isArray(raw.quality)))
    throw new Error(`config quality must be an object (or null to reset to defaults); got ${JSON.stringify(raw.quality)}`);
  const cfg: RepoConfig = {
    repo: raw.repo,
    slug: raw.slug ?? raw.repo.split("/")[1],
    default_branch: raw.default_branch ?? "main",
    origin_url: raw.origin_url,
    attempts: raw.attempts ?? DEFAULTS.attempts,
    merge: { ...DEFAULTS.merge, ...raw.merge },
    models: raw.models ?? { default: {} },
    timeouts: { ...DEFAULTS.timeouts, ...raw.timeouts },
    scenario: {
      ports: raw.scenario?.ports ?? [],
      runtime: raw.scenario?.runtime,
      holdout: raw.scenario?.holdout,
    },
    skip_labels: raw.skip_labels ?? DEFAULTS.skip_labels,
    trusted_authors: raw.trusted_authors ?? [],
    secrets: raw.secrets ?? [],
    secrets_stages: raw.secrets_stages ?? ["implement", "acceptance"],
    discoveries: { ...DEFAULTS.discoveries, ...(raw.discoveries ?? {}) },
    ui: { ...DEFAULTS.ui, ...(raw.ui ?? {}) },
    limits: { ...DEFAULTS.limits, ...(raw.limits ?? {}) },
    scheduling: { ...DEFAULTS.scheduling, ...(raw.scheduling ?? {}) },
    acceptance: { ...DEFAULTS.acceptance, ...(raw.acceptance ?? {}) },
    quality: { ...DEFAULTS.quality, ...(raw.quality ?? {}) },
    pi: {
      ...DEFAULTS.pi,
      ...raw.pi,
      // nested merge so a repo patching {"pi":{"web":{"search":false}}} keeps
      // the other flag at its default instead of silently re-enabling it
      web: { ...DEFAULTS.pi.web, ...(raw.pi?.web ?? {}) },
    },
    env: {
      ...DEFAULTS.env,
      ...raw.env,
      instabox: { ...DEFAULTS.env.instabox, ...(raw.env?.instabox ?? {}) },
      // machine blocks are optional; merge so a mode flip needs only mode
      boxd: { ...DEFAULTS.env.boxd!, ...(raw.env?.boxd ?? {}) },
      daytona: { ...DEFAULTS.env.daytona!, ...(raw.env?.daytona ?? {}) },
      e2b: { ...DEFAULTS.env.e2b!, ...(raw.env?.e2b ?? {}) },
      instavm: { ...DEFAULTS.env.instavm!, ...(raw.env?.instavm ?? {}) },
      docker_cloud: { ...DEFAULTS.env.docker_cloud!, ...(raw.env?.docker_cloud ?? {}) },
    },
  };
  // the CI reporting window is a whole number of seconds; a typo'd negative
  // or 10e9 turns a stalled workflow into either an instant fail or a day-long
  // hang, so reject it at write time like the other numeric knobs
  if (!Number.isInteger(cfg.merge.ci_grace_seconds) || cfg.merge.ci_grace_seconds < 0 || cfg.merge.ci_grace_seconds > 3600)
    throw new Error(
      `config merge.ci_grace_seconds must be a whole number of seconds from 0 to 3600 (got ${JSON.stringify(cfg.merge.ci_grace_seconds)})`
    );
  if (cfg.env.mode === "boxd" && !cfg.env.boxd?.repo_dir)
    throw new Error(`config env.mode "boxd" requires env.boxd.repo_dir (the in-machine clone path)`);
  if (cfg.env.mode === "daytona" && !cfg.env.daytona?.repo_dir)
    throw new Error(`config env.mode "daytona" requires env.daytona.repo_dir (the in-sandbox clone path)`);
  if (cfg.env.mode === "e2b" && !cfg.env.e2b?.repo_dir)
    throw new Error(`config env.mode "e2b" requires env.e2b.repo_dir (the in-sandbox clone path)`);
  if (cfg.env.mode === "instavm" && !cfg.env.instavm?.repo_dir)
    throw new Error(`config env.mode "instavm" requires env.instavm.repo_dir (the in-VM clone path)`);
  if (cfg.env.mode === "docker-cloud") {
    if (!cfg.env.docker_cloud?.repo_dir)
      throw new Error(`config env.mode "docker-cloud" requires env.docker_cloud.repo_dir (the in-sandbox clone path)`);
    const ttl = cfg.env.docker_cloud.ttl_minutes;
    if (ttl !== undefined && (!Number.isInteger(ttl) || ttl < 1 || ttl > 1440))
      throw new Error(
        `config env.docker_cloud.ttl_minutes must be a whole number of minutes from 1 to 1440 (the cloud's 24h-from-creation ceiling); got ${JSON.stringify(ttl)}`
      );
  }
  // web flags must be booleans — a string "false" from a bad remote patch
  // would otherwise truthy through and flip the toggle the operator meant
  // to close (same fail-fast rule as the roster checks: reject at write time)
  if (cfg.discoveries!.auto_file !== undefined && typeof cfg.discoveries!.auto_file !== "boolean")
    throw new Error(`config discoveries.auto_file must be true or false (got ${JSON.stringify(cfg.discoveries!.auto_file)})`);
  for (const k of ["enabled", "enforce", "visual_gate"] as const) {
    if (cfg.ui![k] !== undefined && typeof cfg.ui![k] !== "boolean")
      throw new Error(`config ui.${k} must be true or false (got ${JSON.stringify(cfg.ui![k])})`);
  }
  // a typo'd shape here would widen or silently empty the trust list, so it
  // fails fast like the boolean flags above
  if (!Array.isArray(cfg.trusted_authors) || cfg.trusted_authors.some((a) => typeof a !== "string" || !/^[^\s]+$/.test(a)))
    throw new Error(`config trusted_authors must be an array of GitHub logins (got ${JSON.stringify(cfg.trusted_authors)})`);
  // the per-repo secrets contract: NAMES only (values live in the 600-mode
  // file), env-var-shaped, and never a name the factory delivers itself — a
  // typo'd shape would silently drop the readiness gate, so it fails fast
  if (!Array.isArray(cfg.secrets) || cfg.secrets.some((s) => typeof s !== "string" || !SECRET_NAME_RE.test(s)))
    throw new Error(`config secrets must be an array of environment-variable names (got ${JSON.stringify(cfg.secrets)})`);
  const reservedSecrets = cfg.secrets.filter(isReservedSecretName);
  if (reservedSecrets.length > 0)
    throw new Error(
      `config secrets must not declare ${reservedSecrets.join(", ")} — reserved by the factory (delivered secrets and stage runtime plumbing)`
    );
  const secretStages = ["plan", "implement", "review", "acceptance"];
  if (
    !Array.isArray(cfg.secrets_stages) ||
    cfg.secrets_stages.some((stage) => !secretStages.includes(stage as string))
  )
    throw new Error(`config secrets_stages must be an array of ${secretStages.join(" | ")} (got ${JSON.stringify(cfg.secrets_stages)})`);
  cfg.secrets_stages = [...new Set(cfg.secrets_stages)];
  // Docker Cloud Sandboxes bill per sandbox-hour ($0.14/h at the small size),
  // so the fleet's 60-attempt default would let one repo spend ~$8/day and a
  // handful of repos drain a $250 credit in days. A repo that opts into the
  // cloud lane and does not pick a ceiling gets a cloud-priced one instead.
  if (cfg.env.mode === "docker-cloud" && raw.limits?.daily_attempts === undefined) cfg.limits!.daily_attempts = 10;
  const daily = cfg.limits!.daily_attempts;
  if (daily !== undefined && (!Number.isInteger(daily) || daily < 0))
    throw new Error(`config limits.daily_attempts must be a whole number, 0 for no ceiling (got ${JSON.stringify(daily)})`);
  const dailyCost = cfg.limits!.daily_cost_usd;
  if (dailyCost !== undefined && (typeof dailyCost !== "number" || !Number.isFinite(dailyCost) || dailyCost < 0))
    throw new Error(`config limits.daily_cost_usd must be a non-negative number of dollars, 0 for no ceiling (got ${JSON.stringify(dailyCost)})`);
  validateScheduling(cfg);
  validateAcceptance(cfg);
  validateQuality(cfg);
  const web = cfg.pi.web!;
  for (const k of ["search", "fetch"] as const) {
    if (web[k] !== undefined && typeof web[k] !== "boolean")
      throw new Error(`config pi.web.${k} must be true or false (got ${JSON.stringify(web[k])})`);
  }
  if (!cfg.models.default) cfg.models.default = {};
  // fail fast on a missing base model rather than at lap time
  resolveModels(cfg, "implement");
  return cfg;
}

/** scheduling block checks — same fail-fast rule as the flags above: a bad
 *  remote patch is rejected at write time, never discovered at lap time */
function validateScheduling(cfg: RepoConfig) {
  const s = cfg.scheduling!;
  if (!["high", "normal", "low"].includes(s.priority as string))
    throw new Error(`config scheduling.priority must be "high", "normal" or "low" (got ${JSON.stringify(s.priority)})`);
  for (const k of ["spill_over", "parallel"] as const) {
    if (typeof s[k] !== "boolean") throw new Error(`config scheduling.${k} must be true or false (got ${JSON.stringify(s[k])})`);
  }
  if (!Number.isInteger(s.max_lanes) || s.max_lanes! < 1 || s.max_lanes! > 10)
    throw new Error(`config scheduling.max_lanes must be a whole number from 1 to 10 (got ${JSON.stringify(s.max_lanes)})`);
  const machine = isMachineMode(cfg.env.mode);
  if (s.parallel && !machine)
    throw new Error(
      `config scheduling.parallel requires a machine env.mode ("${MACHINE_MODES.join('" | "')}") (got "${cfg.env.mode}"): every parallel lap needs its own machine`
    );
  if (s.spill_over) {
    if (!machine)
      throw new Error(
        `config scheduling.spill_over requires a machine env.mode ("${MACHINE_MODES.join('" | "')}") (got "${cfg.env.mode}")`
      );
    // cross-platform spill targets resolve their clone path and snapshot from
    // the config defaults (every machine block is always merged in), so no
    // per-platform cross-requirement remains — a target whose fleet snapshot
    // was never baked fails the spilled lap at machine create, loudly.
  }
}

/** acceptance block checks (docs/acceptance.md) — booleans strict like the
 *  other toggles (a string "true" from a hand edit would silently disable a
 *  feature the operator meant to turn on), the floor one of penthera's
 *  severity words, the caps whole minutes so a typo'd 10e9 or "ten" fails
 *  here instead of turning a hung run into a stuck tick. */
function validateAcceptance(cfg: RepoConfig) {
  const a = cfg.acceptance!;
  for (const k of ["e2e", "prd_check", "security", "security_public", "screens", "screens_mobile", "screens_full_page"] as const) {
    if (a[k] !== undefined && typeof a[k] !== "boolean")
      throw new Error(`config acceptance.${k} must be true or false (got ${JSON.stringify(a[k])})`);
  }
  if (a.severity_floor !== undefined && !(SECURITY_SEVERITIES as readonly string[]).includes(a.severity_floor))
    throw new Error(`config acceptance.severity_floor must be one of ${SECURITY_SEVERITIES.join(" | ")} (got ${JSON.stringify(a.severity_floor)})`);
  for (const k of ["e2e_minutes", "prd_minutes"] as const) {
    if (a[k] !== undefined && (!Number.isInteger(a[k]) || a[k]! < 1))
      throw new Error(`config acceptance.${k} must be a whole number of minutes, at least 1 (got ${JSON.stringify(a[k])})`);
  }
  if (a.screens_max !== undefined && (!Number.isInteger(a.screens_max) || a.screens_max < 1 || a.screens_max > 20))
    throw new Error(`config acceptance.screens_max must be a whole number from 1 to 20 (got ${JSON.stringify(a.screens_max)})`);
}

/** quality (docs/code-quality.md) — the structure gate's budgets. A typo'd
 *  string or a negative cap must fail at write time, not silently disable or
 *  invert the ratchet. soft <= hard keeps the warning meaningful. */
function validateQuality(cfg: RepoConfig) {
  const q = cfg.quality!;
  if (q.enabled !== undefined && typeof q.enabled !== "boolean")
    throw new Error(`config quality.enabled must be true or false (got ${JSON.stringify(q.enabled)})`);
  for (const k of ["soft_file_lines", "max_file_lines", "max_new_file_lines", "max_test_lines"] as const) {
    if (q[k] !== undefined && (!Number.isInteger(q[k]) || q[k]! < 1 || q[k]! > 100_000))
      throw new Error(`config quality.${k} must be a whole number of lines from 1 to 100000 (got ${JSON.stringify(q[k])})`);
  }
  if (q.soft_file_lines !== undefined && q.max_file_lines !== undefined && q.soft_file_lines > q.max_file_lines)
    throw new Error(
      `config quality.soft_file_lines (${q.soft_file_lines}) must be <= quality.max_file_lines (${q.max_file_lines}) — the warning cannot sit above the hard cap`
    );
  if (!Array.isArray(q.exempt) || q.exempt.some((g) => typeof g !== "string" || !g.trim()))
    throw new Error(`config quality.exempt must be an array of non-empty glob strings (got ${JSON.stringify(q.exempt)})`);
  // dedupe + clone so a parsed config never aliases the shared DEFAULTS array
  q.exempt = [...new Set(q.exempt.map((g) => g.trim()))];
}
