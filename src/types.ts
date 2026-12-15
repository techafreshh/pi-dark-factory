export interface ModelSpec {
  provider: string;
  model: string;
  thinking?: string;
}

export interface StageModels {
  base: ModelSpec;
  /** tried in order when the base model fails with a provider error; never on timeout */
  fallback: ModelSpec[];
}

export interface ModelEntry extends Partial<ModelSpec> {
  /** "provider/model[:thinking]" strings */
  fallback?: string[];
}

/** The modes that run agent stages inside a disposable platform machine —
 *  the machine-mode family the slot allocator, the janitor and the runtime
 *  context all branch on (docs/execution-modes.md). */
export const MACHINE_MODES = ["instabox", "boxd", "daytona", "e2b", "instavm", "docker-cloud"] as const;
export type MachineMode = (typeof MACHINE_MODES)[number];
export const isMachineMode = (mode: string | undefined | null): mode is MachineMode =>
  (MACHINE_MODES as readonly string[]).includes(mode ?? "");

export interface RepoConfig {
  repo: string;
  slug: string;
  default_branch: string;
  /** override the clone URL (private repos with a token, or test fixtures) */
  origin_url?: string;
  attempts: number;
  merge: {
    method: "squash" | "merge" | "rebase";
    /** names of GitHub checks that must pass before merge; ["*"] autodetects
     *  and is strict: a repo with no active workflows is ungated, but a repo
     *  with active workflows that reports no checks within ci_grace_seconds
     *  fails the lap (no silent "no CI" merge); [] disables the CI gate */
    required_checks: string[];
    /** how long a CI-configured repo gets to report its first check-run
     *  before the lap fails (default 600 = 10 min) */
    ci_grace_seconds: number;
    delete_branch: boolean;
  };
  models: {
    default: ModelEntry;
    [stage: string]: ModelEntry | undefined;
  };
  timeouts: {
    /** default wall-clock limit for any stage without a per-stage override */
    stage_minutes: number;
    /** optional per-stage overrides: plan_minutes / implement_minutes / review_minutes */
    plan_minutes?: number;
    implement_minutes?: number;
    review_minutes?: number;
    checks_minutes: number;
    readiness_seconds: number;
    probe_ms: number;
  };
  scenario: {
    ports: number[];
    runtime?: string;
    holdout?: string;
  };
  /**
   * Execution environment for agent stages. "host" = plain processes.
   * "compose" = every stage runs via `docker compose run --rm <service>`
   * (product-owned compose file in the worktree) or a fallback `docker run`
   * image until the repo ships one — root inside, so pip/apt/go/npm install
   * anything freely; the host stays clean.
   * "instabox" = plan, implement and review run inside a disposable InstaBox
   * microVM (https://instabox.sh) booted from the repo's golden snapshot, and
   * every scenario step runs in the box against its own loopback. The host
   * needs no Docker at all.
   * "boxd" = the same lap shape on boxd.sh microVMs (SDK lifecycle, exec
   * transport; see env.boxd below).
   * "daytona" = the same lap shape on Daytona cloud sandboxes
   * (https://daytona.io, SDK lifecycle + toolbox exec; see env.daytona).
   * "e2b" = the same lap shape on E2B Firecracker sandboxes
   * (https://e2b.dev, SDK lifecycle + commands transport; see env.e2b).
   * "instavm" = the same lap shape on InstaVM microVMs
   * (https://instavm.io, raw-REST lifecycle + async exec; see env.instavm).
   * "docker-cloud" = Docker Cloud Sandboxes (https://docs.docker.com/ai/sandboxes/cloud/):
   * a disposable cloud microVM booted from a per-account snapshot, driven by
   * the official @docker/sandboxes SDK. No host KVM, no local images, no
   * workspace mount — the clone lives in the sandbox (see env.docker_cloud).
   */
  env: {
    mode: "host" | "compose" | MachineMode;
    /** repo-relative path of the product-owned compose file */
    compose_file: string;
    /** service in that compose file the factory runs stages in */
    service: string;
    /** fallback image when the repo has no compose file yet */
    image: string;
    /** host env vars forwarded into the container/machine when present */
    pass_env: string[];
    /** instabox-mode settings */
    instabox: {
      api_base: string;
      /** name of the env var on the factory host holding the X-API-Key */
      api_key_env: string;
      /** template machines boot from when no snapshot exists yet */
      template: string;
      /** per-repo golden snapshot name (built by `foreman bake`); empty =
       *  template. The token "shared-base" resolves per platform through
       *  state/base-snapshot.json (foreman base bake). */
      snapshot: string;
      /** in-machine path the repo is cloned to */
      repo_dir: string;
      /** shell run on the bake machine after clone; empty = clone-only snapshot */
      bake: string;
    };
    /**
     * boxd-mode settings (https://boxd.sh — SDK-driven microVMs, gRPC control
     * plane, exec transport; no ssh anywhere). Machine lifecycle rides the
     * official SDK; in-box scripts ride a hardened exec wrapper that enforces
     * its deadline in-box (setsid process group, TERM→KILL) because the
     * platform's server-side exec timeout never surfaces under Bun.
     */
    boxd?: {
      /** in-machine path the repo is cloned to */
      repo_dir: string;
      /** snapshot machines boot from; default factory-base-boxd-r1. The
       *  token "shared-base" resolves to this platform's fleet base. */
      snapshot?: string;
      /** shell run on the bake machine after clone; empty = clone-only */
      bake?: string;
      /** boxd region; default = the org's default region */
      region?: string;
    };
    /** daytona-mode settings (https://daytona.io — SDK lifecycle, toolbox
     *  exec). Auth comes from DAYTONA_API_KEY on the factory host. */
    daytona?: {
      /** in-machine path the repo is cloned to (the sandbox user's home) */
      repo_dir: string;
      /** snapshot sandboxes boot from; empty until a per-repo bake. The
       *  token "shared-base" resolves to this platform's fleet base
       *  (foreman base bake). */
      snapshot?: string;
      /** shell run on the bake sandbox after clone; empty = clone-only snapshot */
      bake?: string;
    };
    /** e2b-mode settings (https://e2b.dev — SDK lifecycle, commands
     *  transport). Auth comes from E2B_API_KEY on the factory host. */
    e2b?: {
      /** in-machine path the repo is cloned to (the sandbox user's home) */
      repo_dir: string;
      /** template sandboxes boot from; empty until a per-repo bake. The
       *  token "shared-base" resolves to this platform's fleet base. */
      snapshot?: string;
      /** shell run in the template build after clone; empty = clone-only */
      bake?: string;
    };
    /** instavm-mode settings (https://instavm.io — raw-REST lifecycle,
     *  async exec). Auth comes from INSTAVM_API_KEY on the factory host. */
    instavm?: {
      /** in-machine path the repo is cloned to (matches the snapshot
       *  builder's fixed /app/repo clone path) */
      repo_dir: string;
      /** snapshot VMs boot from; empty until a per-repo bake. The token
       *  "shared-base" resolves to this platform's fleet base (a giant dev
       *  base does not fit InstaVM's 3 GiB snapshot build disk). */
      snapshot?: string;
      /** shell run in the snapshot build after the platform's clone */
      bake?: string;
      /** REST base; default https://api.instavm.io/v1 */
      api_base?: string;
    };
    /** docker-cloud-mode settings (https://docs.docker.com/ai/sandboxes/cloud/).
     *  Auth comes from DOCKER_ID + DOCKER_PAT on the factory host (a Docker
     *  PAT with the sandbox:use permission). Cloud sandboxes have no host
     *  workspace: the repo is cloned into repo_dir inside the sandbox. */
    docker_cloud?: {
      /** in-sandbox path the repo is cloned to; the workspace root is
       *  WORKSPACE_DIR in the base image (default /home/agent/workspace) */
      repo_dir: string;
      /** cloud snapshot the lap restores; "shared-base" resolves through
       *  state/base-snapshot.json (foreman base bake --platform docker-cloud).
       *  A per-repo bake saves <slug>-base and switches this value. */
      snapshot?: string;
      /** shell run in the per-repo bake after the platform's clone */
      bake?: string;
      /** per-sandbox lifetime; the service deletes the sandbox when it lapses
       *  (default 120; max 1440 = the cloud's 24h-from-creation ceiling) */
      ttl_minutes?: number;
    };
  };
  skip_labels: string[];
  /**
   * GitHub logins (beyond the repo owner and the factory's own gh account,
   * which are always trusted) whose issues intake may claim. The issue body
   * goes verbatim into agent prompts, and on a public repo anyone can open
   * an issue — so an issue from anyone else is skipped, never planned.
   */
  trusted_authors?: string[];
  /**
   * Environment-variable NAMES (never values) of the product credentials
   * this repo expects — a product's own third-party keys, not the factory's.
   * Values live in state/repos/<slug>/secrets.env (600, outside this file,
   * never in backups, never in a snapshot) and are injected into the stages
   * named by `secrets_stages` and every scenario run through the same
   * channels model keys use (src/secrets.ts). Only declared names are
   * injected — an undeclared line in the file is status-visible but never
   * reaches a stage. A declared name that is unset makes ticks skip the repo
   * with a receipt instead of burning attempts on a product that cannot boot.
   */
  secrets?: string[];
  /**
   * Agent stages that may receive the declared product secrets (default
   * `["implement", "acceptance"]`). Scenarios always get them; plan and
   * review are read-only and excluded unless a repo explicitly opts in.
   */
  secrets_stages?: ("plan" | "implement" | "review" | "acceptance")[];
  pi: {
    binary: string;
    tools: string[];
    plan_tools: string[];
    extra_args: string[];
    /**
     * Web-grounding tools for the lap agents (TinyFish-backed web_search /
     * web_fetch pi extension, read-only network calls). Defaults both on;
     * a repo opts out with {"pi": {"web": {"search": false, "fetch": false}}}.
     * The tools only activate when the extension is actually deliverable —
     * a missing extension file degrades to the repo's plain tool list.
     */
    web?: {
      search?: boolean;
      fetch?: boolean;
    };
  };
  /** discoveries harvest: auto_file=true files new reviewer discoveries as
   *  `[discovery]` issues straight after each review (title-deduped), so the
   *  factory works future-bug candidates like any backlog item. */
  discoveries?: { auto_file?: boolean };
  /** UI contract (docs/ui-quality.md). enabled=false keeps the legacy escape
   *  hatch: ignore the pi-skills/ui router and build frontend from scratch
   *  with the repo's stack (no UI skill injection, no UI gate, no visual gate,
   *  no onboarding DESIGN.md baseline). enforce=true (default) makes verify
   *  require Tailwind + an approved UI library + docs/UI_LIBRARY.md + a valid
   *  repo-root DESIGN.md (+ components.json for React/Next) on any diff that
   *  touches frontend files; @ui-sdk/* is allowed only as an exact-pinned,
   *  ledger-recorded additive behavior layer. visual_gate=true (default)
   *  captures desktop + mobile screenshots in verify and hands them to review. */
  ui?: { enabled?: boolean; enforce?: boolean; visual_gate?: boolean };
  /** spend ceiling: daily_attempts caps implement attempts per repo per UTC
   *  day (default 60; 0 = no ceiling). It counts the ledger's implement
   *  stage runs, so revives, unblocks and infra deferrals cannot reset it.
   *  daily_cost_usd is the same ceiling in dollars, summed from pi's
   *  recorded `stage_runs.cost` (default 0 = off). One lap can overshoot the
   *  cap; the next lap is refused until 00:00 UTC. */
  limits?: { daily_attempts?: number; daily_cost_usd?: number };
  /** machine-slot scheduling (docs/parallel-mode.md). priority orders this
   *  repo's slot requests fleet-wide (aging raises a waiting request one level
   *  per PDF_AGING_MINUTES); spill_over lets a lap run on the other machine
   *  platform when this repo's own pool is full; parallel runs up to
   *  max_lanes laps at once (machine modes only), landing through a per-repo
   *  merge queue. */
  scheduling?: {
    priority?: SchedulingPriority;
    spill_over?: boolean;
    parallel?: boolean;
    max_lanes?: number;
  };
  /** PRD-delivery acceptance (docs/acceptance.md). The e2e gate is ON by
   *  default: the authored browser suite runs in the lap's product-up window
   *  and blocks the merge on real test failures; it skips safely while no
   *  suite exists yet (the first PRD walk authors one). prd_check walks the
   *  whole stored PRD against the live product when the backlog drains (gaps
   *  become issues the laps fix) and security scans merged main with penthera
   *  per merge — both opt-in, because they spend tokens or file issues.
   *  e2e and prd_check need a browser toolchain — host/compose repos via
   *  `foreman host-tools`, machine repos via a re-`bake` (the toolchain rides
   *  into the snapshot). */
  acceptance?: {
    /** verify-stage e2e gate (blocks the merge on real test failures) */
    e2e?: boolean;
    /** drain-time full PRD acceptance walk (files [prd-gap] issues) */
    prd_check?: boolean;
    /** penthera security scan per merge (files [security] issues) */
    security?: boolean;
    /** file [security] issues even on a PUBLIC repo. Default true (operator
     *  call, 2026-11-16): findings are visible everywhere by default. A repo
     *  that treats its tracker as sensitive opts OUT with an explicit false —
     *  the scan still runs and receipts there, it just does not publish, and
     *  an unreadable visibility fails closed for that repo. */
    security_public?: boolean;
    /** penthera findings below this stay receipt-only (default medium) */
    severity_floor?: SecuritySeverity;
    /** wall-clock cap of one e2e suite run (default 10) */
    e2e_minutes?: number;
    /** success tour: after a GREEN suite, screenshot the product's key routes
     *  with agent-browser and attach them to the PR evidence comment. Default
     *  true; a host/box without agent-browser skips with a receipt. */
    screens?: boolean;
    /** max routes captured per tour (default 8, 1..20) */
    screens_max?: number;
    /** also capture a 390x844 mobile viewport per route (default false) */
    screens_mobile?: boolean;
    /** full-page captures (default true); false = viewport only */
    screens_full_page?: boolean;
    /** wall-clock cap of the drain-time acceptance walk (default 25) */
    prd_minutes?: number;
  };
  /** deterministic changed-file line budgets (src/structure.ts) */
  quality?: QualityConfig;
}

/**
 * The deterministic structure gate (docs/code-quality.md). Every changed code
 * file is measured against these budgets in verify: a new file over the cap
 * fails, a file crossing the cap fails, and a file already over the cap may
 * shrink or stay flat but never grow. Omit the block to use the defaults;
 * `enabled:false` is the escape hatch for a legacy repo that cannot be gated
 * yet (the factory will otherwise keep appending to its god files).
 */
export interface QualityConfig {
  enabled?: boolean;
  /** warn-only line count (receipts/evidence, never a gate) */
  soft_file_lines?: number;
  /** hard cap for a source file */
  max_file_lines?: number;
  /** hard cap for a source file the diff CREATES (a new file has no legacy) */
  max_new_file_lines?: number;
  /** hard cap for a test/spec file; tests are append-heavy by nature */
  max_test_lines?: number;
  /** repo-relative globs exempt from the gate (generated, vendored, data) */
  exempt?: string[];
}

export type SchedulingPriority = "high" | "normal" | "low";

/** penthera's severity axis (the JSON report's `findings[].severity`) and the
 *  acceptance block's severity_floor scale, ordered weakest to strongest. */
export const SECURITY_SEVERITIES = ["low", "medium", "high", "critical"] as const;
export type SecuritySeverity = (typeof SECURITY_SEVERITIES)[number];

export interface IssueLite {
  number: number;
  title: string;
  body: string;
  labels: string[];
  /** login of the account that opened the issue (gh's author object,
   *  normalized at the boundary like labels) */
  author?: string;
  createdAt?: string;
  state?: string;
}

export interface PrLite {
  number: number;
  title: string;
  body: string;
  headRefName: string;
}

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  /** pi's computed dollar cost for the messages — summed like the tokens */
  cost?: number;
}

/** "acceptance" is the drain-time PRD walk (docs/acceptance.md): an agent
 *  stage like plan/implement/review, recorded in stage_runs, but it runs no
 *  gates, undoes nothing, and bootstraps nothing (the walk prepares its own
 *  machine and keeps the product serving while the agent works). */
export type StageName = "plan" | "implement" | "review" | "acceptance";
