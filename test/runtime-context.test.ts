import { describe, expect, test } from "bun:test";
import { buildRuntimeContext, dockerCloudRuntimeFacts } from "../src/runtime-context";
import { machineNameFor } from "../src/instabox";
import { buildStageCmd } from "../src/env";
import type { RepoConfig } from "../src/types";

const cfg = (mode: "host" | "compose" | "instabox"): RepoConfig =>
  ({
    repo: "acme/app",
    slug: "app",
    default_branch: "main",
    attempts: 3,
    merge: { method: "squash", required_checks: [], ci_grace_seconds: 600, delete_branch: true },
    models: { default: { provider: "x", model: "y" } },
    timeouts: { stage_minutes: 30, checks_minutes: 30, readiness_seconds: 10, probe_ms: 1000 },
    scenario: { ports: [8100, 8102] },
    skip_labels: [],
    pi: { binary: "pi", tools: ["read"], plan_tools: ["read"], extra_args: [] },
    env: { mode, compose_file: "docker-compose.yml", service: "worker", image: "ubuntu:24.04", pass_env: [] },
  }) as any;

describe("buildRuntimeContext (the where-am-I brief)", () => {
  const ctx = buildRuntimeContext(cfg("compose"), {
    repo: "acme/app",
    slug: "app",
    issue: 3,
    issueTitle: "Inline rules: bold, italic",
    stage: "implement",
    attempt: 2,
    attemptsMax: 3,
    branch: "factory/issue-3",
    base: "main",
    mode: "compose",
    where: "inside the product's own docker compose worker service",
    cwd: "/home/factory/state/worktrees/app/issue-3",
    toolchain: "the worker image provides the runtime",
  });

  test("carries the identity facts", () => {
    expect(ctx).toContain("acme/app");
    expect(ctx).toContain("#3");
    expect(ctx).toContain("Inline rules");
    expect(ctx).toContain("attempt 2/3");
    expect(ctx).toContain("factory/issue-3 (base: main)");
    expect(ctx).toContain("Execution mode: compose");
  });

  test("states the gates and the commit discipline", () => {
    expect(ctx).toContain("changed");
    expect(ctx).toContain("black-box scenario probes");
    expect(ctx).toContain("review");
    expect(ctx).toContain("git add -A && git commit");
  });

  test("declares the boundaries that laps keep tripping on", () => {
    expect(ctx).toContain("Never edit git config");
    expect(ctx).toContain("OUTSIDE this repo");
    expect(ctx).toContain("English only");
  });

  test("carries the structure budget, the ratchet and the skill pointer", () => {
    expect(ctx).toContain("structure");
    expect(ctx).toContain("over 800 lines fail");
    expect(ctx).toContain("may not grow");
    expect(ctx).toContain("software-engineering");
  });

  test("the ui router stays silent unless disabled", () => {
    expect(ctx).not.toContain("UI libraries");
  });

  test("the repo AGENTS.md operating manual is injected with precedence over gates", () => {
    const withDoc = buildRuntimeContext(cfg("compose"), {
      repo: "acme/app",
      slug: "app",
      issue: 3,
      issueTitle: "Inline rules: bold, italic",
      stage: "implement",
      attempt: 1,
      attemptsMax: 3,
      branch: "factory/issue-3",
      base: "main",
      mode: "compose",
      where: "compose",
      cwd: "/tmp",
      toolchain: "node",
      agentsDoc: "# Rules\n\n## Commands\nRun `bun test`.\n",
    });
    expect(withDoc).toContain("Repository operating rules (AGENTS.md");
    expect(withDoc).toContain("Run `bun test`.");
    expect(withDoc).toContain("remain authoritative if it conflicts");
    expect(ctx).not.toContain("Repository operating rules");
  });

  test("oversized AGENTS.md is capped in the brief and points at the full file", () => {
    const withDoc = buildRuntimeContext(cfg("compose"), {
      repo: "acme/app",
      slug: "app",
      issue: 3,
      issueTitle: "x",
      stage: "plan",
      attempt: 1,
      attemptsMax: 3,
      branch: "factory/issue-3",
      base: "main",
      mode: "compose",
      where: "compose",
      cwd: "/tmp",
      toolchain: "node",
      agentsDoc: "# Rules\n" + "z".repeat(20_000),
    });
    expect(withDoc).toContain("AGENTS.md truncated");
    expect(withDoc.length).toBeLessThan(16_000);
  });

  test("UI issues get the UI contract line and deterministic ui/visual gate names", () => {
    const uiCtx = buildRuntimeContext(cfg("compose"), {
      repo: "acme/app",
      slug: "app",
      issue: 5,
      issueTitle: "Build the library page",
      stage: "implement",
      attempt: 1,
      attemptsMax: 3,
      branch: "factory/issue-5",
      base: "main",
      mode: "compose",
      where: "inside the product's own docker compose worker service",
      cwd: "/home/factory/state/worktrees/app/issue-5",
      toolchain: "the worker image provides the runtime",
      uiIssue: true,
    });
    expect(uiCtx).toContain("UI contract: this is a UI issue");
    expect(uiCtx).toContain("ui (frontend diffs require Tailwind CSS");
    expect(uiCtx).toContain("docs/UI_LIBRARY.md + DESIGN.md");
    expect(uiCtx).toContain("@ui-sdk");
    expect(uiCtx).toContain("visual (desktop + 390×844 screenshots");
  });
});

describe("docker-cloud mode plumbing", () => {
  test("the where/toolchain brief names the sandbox, clone path and account egress policy", () => {
    const base = cfg("instabox");
    const dc = {
      ...base,
      env: {
        ...base.env,
        mode: "docker-cloud",
        docker_cloud: { repo_dir: "/home/agent/workspace/repo", snapshot: "shared-base", ttl_minutes: 120 },
      },
    } as any;
    const f = dockerCloudRuntimeFacts(dc, 3, 7);
    expect(f.where).toContain("Docker Cloud sandbox");
    expect(f.where).toContain("pdf-app-i3-g7");
    expect(f.where).toContain("/home/agent/workspace/repo");
    expect(f.where).toContain("account policy");
    expect(f.toolchain).toContain("bun");
    expect(f.toolchain).toContain("account policy");
  });
});

describe("ui router suppression (config ui.enabled=false)", () => {
  test("disabled repos are told to build from scratch and never install libraries", () => {
    const off = buildRuntimeContext(cfg("compose"), {
      repo: "acme/app",
      slug: "app",
      issue: 3,
      issueTitle: "Inline rules: bold, italic",
      stage: "implement",
      attempt: 2,
      attemptsMax: 3,
      branch: "factory/issue-3",
      base: "main",
      mode: "compose",
      where: "inside the product's own docker compose worker service",
      cwd: "/home/factory/state/worktrees/app/issue-3",
      toolchain: "the worker image provides the runtime",
      uiLibraries: false,
    });
    expect(off).toContain("UI libraries: DISABLED for this repo");
    expect(off).toContain("ignore the `ui` skill");
    expect(off).toContain("never install component libraries");
  });

  test("quality.enabled=false does not announce the structure gate", () => {
    const info = {
      repo: "acme/app",
      slug: "app",
      issue: 3,
      issueTitle: "x",
      stage: "implement" as const,
      attempt: 1,
      attemptsMax: 3,
      branch: "factory/issue-3",
      base: "main",
      mode: "compose" as const,
      where: "compose",
      cwd: "/tmp",
      toolchain: "node",
    };
    const c = buildRuntimeContext({ ...cfg("compose"), quality: { enabled: false } } as any, info);
    expect(c).toContain("Structure gate: DISABLED");
    expect(c).not.toContain("source over 800 lines fail");
    expect(c).not.toContain("may not grow");
  });

  test("disabled ui/visual gates are not advertised", () => {
    const info = {
      repo: "acme/app",
      slug: "app",
      issue: 3,
      issueTitle: "Build the page",
      stage: "implement" as const,
      attempt: 1,
      attemptsMax: 3,
      branch: "factory/issue-3",
      base: "main",
      mode: "compose" as const,
      where: "compose",
      cwd: "/tmp",
      toolchain: "node",
      uiIssue: true,
    };
    const off = buildRuntimeContext({ ...cfg("compose"), ui: { enabled: false } } as any, info);
    expect(off).toContain("UI libraries: DISABLED");
    expect(off).not.toContain("ui (frontend diffs require Tailwind");
    expect(off).not.toContain("visual (desktop");

    const noGates = buildRuntimeContext(
      { ...cfg("compose"), ui: { enforce: false, visual_gate: false } } as any,
      info
    );
    expect(noGates).not.toContain("ui (frontend diffs require Tailwind");
    expect(noGates).not.toContain("visual (desktop");
  });
});

describe("instabox mode plumbing", () => {
  test("machine name is stable per lap", () => {
    expect(machineNameFor("mdrender", 3)).toBe("pdf-mdrender-i3");
  });

  test("stages without a machine bridge run host-side in instabox mode", () => {
    // the CLI-bridge design that prefixed stages with `instabox ssh <machine>`
    // lost to machine.callStage — and that binary was never installed
    // host-side, so the old name derivation turned every plan spawn into an
    // empty "pi exited 127" (spawn ENOENT). Plan is host-side by design; the
    // in-box stages (implement/review/scenarios) never reach buildStageCmd.
    const s = buildStageCmd(cfg("instabox"), "/wt", "/state", "pdf-app-9-plan-1-x");
    expect(s.containerized).toBe(false);
    expect(s.argvPrefix).toEqual([]);
    expect(s.cleanup).toBeUndefined();
  });
});
