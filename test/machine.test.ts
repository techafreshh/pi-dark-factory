import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LapMachine, STAGE_DRIVER, bootstrapScriptFor, buildMachineEnvFile, callMachineStage, machineBash, outcomeFromRun, PortForwarder, type SshTarget } from "../src/machine";
import { InstaBox } from "../src/instabox";
import { callPi } from "../src/pi";
import { extensionPresent } from "../src/webtools";
import type { RepoConfig, StageModels } from "../src/types";

const GIT_ID = "-c user.email=t@t.io -c user.name=Test";

// ── fake gateway ─────────────────────────────────────────────────────────────
// A bash script standing in for `ssh`: runs the remote command locally (the
// command strings the factory builds are plain bash), or emits canned output.

let worldDir = "";

const FAKE_SSH = `#!/usr/bin/env bash
# fake instabox ssh gateway. The last argv element is the remote command.
for a in "$@"; do CMD="$a"; done
if [ -n "\${FAKE_SSH_OUT:-}" ]; then cat "$FAKE_SSH_OUT"; exit "\${FAKE_SSH_EXIT:-0}"; fi
exec bash -c "$CMD"
`;

function fakePiScript(mode: "ok" | "provider_fail" | "no_commit" | "dirty" | "messy_reader"): string {
  // a pi stand-in: prints the pi --mode json event stream; commits real work
  const lines: string[] = ["#!/usr/bin/env bash"];
  if (mode === "provider_fail") {
    lines.push(
      'echo \'{"type":"message_start","message":{"role":"assistant"}}\'',
      "echo '{\"type\":\"error\",\"error\":\"provider 500\"}' >&2",
      "exit 3"
    );
  }
  if (mode === "ok" || mode === "no_commit" || mode === "dirty") {
    lines.push(
      'echo \'{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"did the thing"}]},"usage":{"input_tokens":10,"output_tokens":5}}\'',
      'echo \'{"type":"agent_end"}\''
    );
  }
  if (mode === "ok") {
    lines.push('echo "hello from fake pi" >> implemented.txt', `git add implemented.txt`, `git ${GIT_ID} commit -q -m "fake implement"`);
  }
  if (mode === "dirty") {
    lines.push('echo "sneaky" >> uncommitted.txt');
  }
  if (mode === "messy_reader") {
    // a "read-only" planner that touches everything bash lets it touch:
    // a commit, a tracked edit, untracked files, then a branch switch
    lines.push(
      'echo \'{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"## Problem\\nthe plan"}]},"usage":{"input_tokens":10,"output_tokens":5}}\'',
      'echo "planner edit" >> README.md',
      "echo junk > planner-junk.txt",
      `git add -A && git ${GIT_ID} commit -q -m "planner commit"`,
      'echo "uncommitted planner edit" >> README.md',
      "mkdir -p newdir && echo x > newdir/f.txt",
      "git checkout -q -b planner-scratch"
    );
  }
  lines.push("exit 0");
  return lines.join("\n") + "\n";
}

beforeAll(() => {
  worldDir = mkdtempSync(join(tmpdir(), "pdfmach-"));
  const sshPath = join(worldDir, "fake-ssh");
  writeFileSync(sshPath, FAKE_SSH);
  chmodSync(sshPath, 0o755);
  process.env.PDF_SSH_BIN = sshPath;
});

afterAll(() => {
  delete process.env.PDF_SSH_BIN;
  if (worldDir) rmSync(worldDir, { recursive: true, force: true });
});

const conn: SshTarget = { host: "gateway.test", port: 2222, user: "ibssh_fake" };

function stageModels(fallback: string[] = []): StageModels {
  return { base: { provider: "p", model: "m1" }, fallback: fallback.map(() => ({ provider: "p", model: "m2" })) };
}

// ── machineBash ──────────────────────────────────────────────────────────────

describe("machineBash", () => {
  test("runs the decoded script and returns stdout/stderr", async () => {
    const res = await machineBash(conn, 'echo "héllo ✓"; echo oops >&2; exit 7', { timeoutMs: 15000 });
    expect(res.stdout).toContain("héllo ✓");
    expect(res.stderr).toContain("oops");
    expect(res.code).toBe(7);
  });

  test("timeout kills the session", async () => {
    const res = await machineBash(conn, "sleep 30", { timeoutMs: 800 });
    expect(res.timedOut).toBe(true);
  }, 15000);
});

// ── stage driver over the fake gateway ───────────────────────────────────────

interface StageWorld {
  origin: string;
  clone: string;
  envFile: (gates: boolean, restore?: boolean) => string;
  cfg: RepoConfig;
}

function stageWorld(mode: "ok" | "provider_fail" | "no_commit" | "dirty" | "messy_reader"): StageWorld {
  const repoDir = join(worldDir, `clone-${mode}-${Math.random().toString(36).slice(2, 8)}`);
  const origin = join(worldDir, `origin-${mode}-${Math.random().toString(36).slice(2, 8)}.git`);
  execSync(`git init --bare ${origin}`);
  execSync(`git --git-dir=${origin} symbolic-ref HEAD refs/heads/main`);
  const seed = join(worldDir, "seed");
  execSync(`git clone -q ${origin} ${seed}`);
  writeFileSync(join(seed, "README.md"), "# toy\n");
  execSync(`git -C ${seed} ${GIT_ID} add -A && git -C ${seed} ${GIT_ID} commit -q -m init && git -C ${seed} push -q origin main`);
  rmSync(seed, { recursive: true, force: true });
  execSync(`git clone -q ${origin} ${repoDir}`);

  const piPath = join(worldDir, `fake-pi-${mode}`);
  writeFileSync(piPath, fakePiScript(mode));
  chmodSync(piPath, 0o755);

  const cfg = {
    repo: "acme/toy",
    slug: "toy",
    default_branch: "main",
    origin_url: origin,
    pi: { binary: piPath, tools: [], plan_tools: [], extra_args: [] },
    env: {
      mode: "instabox",
      instabox: { api_base: "", api_key_env: "X", template: "basic", snapshot: "", repo_dir: repoDir, bake: "" },
      pass_env: [],
    },
  } as unknown as RepoConfig;
  return {
    origin,
    clone: repoDir,
    cfg,
    envFile: (gates: boolean, restore = false) => buildMachineEnvFile(cfg, { gates, restore, branch: "factory/issue-1", base: "main" }),
  };
}

const PROMPT = "implement the thing";

describe("callMachineStage (driver runs for real against a local git origin)", () => {
  test("ok path: pi runs, gates pass, branch pushed, usage parsed", async () => {
    const w = stageWorld("ok");
    const res = await callMachineStage(
      conn,
      { models: stageModels(), gates: true, branch: "factory/issue-1", base: "main", envFile: w.envFile(true), prompt: PROMPT, systemPrompt: "sys", timeoutMs: 60000 }
    );
    expect(res.outcome.kind).toBe("ok");
    if (res.outcome.kind === "ok") {
      expect(res.outcome.text).toBe("did the thing");
      expect(res.outcome.usage).toEqual({ input_tokens: 10, output_tokens: 5 });
    }
    expect(res.raw).toContain("did the thing");
    // the branch is on the origin — the machine pushed it
    const refs = execSync(`git --git-dir=${w.origin} for-each-ref --format='%(refname:short)'`).toString();
    expect(refs).toContain("factory/issue-1");
    // and it is one real commit ahead of base (bare origin: no origin/ prefix)
    const ahead = execSync(`git --git-dir=${w.origin} rev-list --count main..factory/issue-1`).toString().trim();
    expect(ahead).toBe("1");
  }, 60000);

  test("gate: uncommitted work fails the stage without advancing the fallback chain", async () => {
    const w = stageWorld("dirty");
    const res = await callMachineStage(
      conn,
      { models: stageModels(["p/m2"]), gates: true, branch: "factory/issue-1", base: "main", envFile: w.envFile(true), prompt: PROMPT, systemPrompt: "sys", timeoutMs: 60000 }
    );
    expect(res.outcome.kind).toBe("spawn_error");
    if (res.outcome.kind === "spawn_error") expect(res.outcome.error).toContain("uncommitted");
    expect(res.modelsTried.length).toBe(1); // a gate verdict is ours, not the model's
  }, 60000);

  test("gate: no commits ahead of base fails the stage", async () => {
    const w = stageWorld("no_commit");
    const res = await callMachineStage(
      conn,
      { models: stageModels(), gates: true, branch: "factory/issue-1", base: "main", envFile: w.envFile(true), prompt: PROMPT, systemPrompt: "sys", timeoutMs: 60000 }
    );
    expect(res.outcome.kind).toBe("spawn_error");
    if (res.outcome.kind === "spawn_error") expect(res.outcome.error).toContain("no commits");
  }, 60000);

  test("provider error advances the fallback chain; success on the second model wins", async () => {
    const w = stageWorld("provider_fail");
    const piPath = join(worldDir, "fake-pi-provider_fail");
    // second model = same pi, but the fake fails only on its FIRST invocation per world
    const counter = join(worldDir, "pi-call-count");
    writeFileSync(counter, "0");
    writeFileSync(
      piPath + "-2",
      [
        "#!/usr/bin/env bash",
        `N=$(($(cat ${counter}) + 1)); echo $N > ${counter}`,
        `if [ "$(cat ${counter})" = "1" ]; then echo '{"type":"error","error":"provider 500"}'; exit 3; fi`,
        `echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"second model worked"}]},"usage":{"input_tokens":1,"output_tokens":2}}'`,
        `echo "file2" > implemented2.txt && git add implemented2.txt && git commit -q -m work2`,
        "exit 0",
      ].join("\n") + "\n"
    );
    chmodSync(piPath + "-2", 0o755);
    const cfg2 = { ...w.cfg, pi: { ...(w.cfg as any).pi, binary: piPath + "-2" } } as RepoConfig;
    const envFile = buildMachineEnvFile(cfg2, { gates: true, branch: "factory/issue-1", base: "main" });
    const res = await callMachineStage(
      conn,
      { models: stageModels(["p/m2"]), gates: true, branch: "factory/issue-1", base: "main", envFile, prompt: PROMPT, systemPrompt: "sys", timeoutMs: 60000 }
    );
    expect(res.outcome.kind).toBe("ok");
    expect(res.modelsTried.length).toBe(2);
    if (res.outcome.kind === "ok") expect(res.outcome.text).toBe("second model worked");
  }, 60000);
});

// ── LapMachine against a fake HTTP control plane ─────────────────────────────

describe("LapMachine (fake control plane)", () => {
  let server: any;
  let baseUrl = "";
  const deletes: string[] = [];
  let machines: Record<string, any> = {};

  beforeAll(() => {
    machines = {};
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        const p = u.pathname;
        if (req.method === "GET" && p === "/v1/machines/pdf-toy-i1") {
          return machines[p] ? new Response(JSON.stringify(machines[p])) : new Response("none", { status: 404 });
        }
        if (req.method === "POST" && p === "/v1/machines") {
          const body = await req.json();
          machines[`/v1/machines/${body.name}`] = { id: "m_1", name: body.name, state: "running" };
          return new Response(JSON.stringify({ id: "op1", state: "pending" }), { status: 202 });
        }
        if (req.method === "GET" && p.startsWith("/v1/operations/")) {
          return new Response(JSON.stringify({ id: "op1", state: "succeeded", machine: { id: "m_1", name: "pdf-toy-i1", state: "running" } }));
        }
        if (req.method === "POST" && p.endsWith("/ssh-tokens")) {
          return new Response(JSON.stringify({ id: "cn1", host: "127.0.0.1", port: 2222, token: "ibssh_fake", expiresAt: new Date(Date.now() + 3600_000).toISOString() }));
        }
        if (req.method === "DELETE" && p.startsWith("/v1/machines/")) {
          // the real API resolves machine IDs only (a name-path DELETE 404s —
          // it once silently no-op'd every lap's destroy); enforce that here
          const seg = p.split("/")[3];
          if (!seg.startsWith("m_")) return new Response("name not resolvable", { status: 404 });
          deletes.push(p);
          delete machines[p];
          return new Response(JSON.stringify({ id: "op", state: "pending" }), { status: 202 });
        }
        if (req.method === "GET" && p === "/v1/snapshots") return new Response(JSON.stringify({ snapshots: [] }));
        return new Response("nf", { status: 404 });
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    server?.stop(true);
  });

  test("ensure → ssh token → stage call → destroy books the machine out", async () => {
    process.env.INSTABOX_API_KEY = "test";
    try {
      const ib = new InstaBox(baseUrl, "test", { pollMs: 1 });
      const w = stageWorld("ok");
      const machine = new LapMachine(ib, w.cfg, 1);
      const res = await machine.callStage("implement", {
        models: stageModels(),
        prompt: PROMPT,
        systemPrompt: "sys",
        timeoutMs: 60000,
      });
      expect(res.outcome.kind).toBe("ok");
      await machine.destroy();
      expect(deletes.some((d) => d.endsWith("/v1/machines/pdf-toy-i1") || d.endsWith("/m_1"))).toBe(true);
    } finally {
      delete process.env.INSTABOX_API_KEY;
    }
  }, 60000);

  test("a plan stage bootstraps the clone itself (it is the lap's first stage) and pushes nothing", async () => {
    process.env.INSTABOX_API_KEY = "test";
    try {
      const ib = new InstaBox(baseUrl, "test", { pollMs: 1 });
      const w = stageWorld("messy_reader");
      rmSync(w.clone, { recursive: true, force: true }); // a fresh box has no clone yet
      const machine = new LapMachine(ib, w.cfg, 1);
      const res = await machine.callStage("plan", { models: stageModels(), prompt: "plan it", systemPrompt: "sys", timeoutMs: 60000 });
      expect(res.outcome.kind).toBe("ok");
      if (res.outcome.kind === "ok") expect(res.outcome.text).toContain("the plan");
      // bootstrap cloned and checked out the issue branch; the reset undid the planner
      expect(execSync(`git -C ${w.clone} rev-parse --abbrev-ref HEAD`).toString().trim()).toBe("factory/issue-1");
      expect(execSync(`git -C ${w.clone} status --porcelain`).toString()).toBe("");
      expect(execSync(`git -C ${w.clone} log --format=%s`).toString()).not.toContain("planner commit");
      // no gates for a plan: nothing reached the origin
      expect(execSync(`git --git-dir=${w.origin} for-each-ref --format='%(refname:short)'`).toString()).not.toContain("factory/issue-1");
      await machine.destroy();
    } finally {
      delete process.env.INSTABOX_API_KEY;
    }
  }, 60000);
});

describe("buildMachineEnvFile (token resolution)", () => {
  const miniCfg = {
    repo: "acme/toy",
    slug: "toy",
    default_branch: "main",
    pi: { binary: "pi", tools: [], plan_tools: [], extra_args: [] },
    secrets: ["STRIPE_KEY"],
    secrets_stages: ["implement", "acceptance"],
    env: { mode: "instabox", instabox: { api_base: "", api_key_env: "X", repo_dir: "/data/repo" }, pass_env: ["GITHUB_TOKEN"] },
  } as unknown as RepoConfig;

  afterEach(() => {
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.TINYFISH_API_KEY;
    delete process.env.PDF_SKILLS_DIR;
  });

  test("GH_TOKEN (the service env name) exports as GITHUB_TOKEN", () => {
    process.env.GH_TOKEN = "gh_test_token";
    const f = buildMachineEnvFile(miniCfg, { gates: true, branch: "factory/issue-1", base: "main" });
    expect(f).toContain("export GITHUB_TOKEN='gh_test_token'");
  });

  test("an explicit GITHUB_TOKEN wins over GH_TOKEN", () => {
    process.env.GH_TOKEN = "gh_loser";
    process.env.GITHUB_TOKEN = "gh_winner";
    const f = buildMachineEnvFile(miniCfg, { gates: true, branch: "factory/issue-1", base: "main" });
    expect(f).toContain("export GITHUB_TOKEN='gh_winner'");
  });

  test("TINYFISH_API_KEY force-passes a pass_env list that predates web grounding", () => {
    process.env.TINYFISH_API_KEY = "tf_test_key";
    const f = buildMachineEnvFile(miniCfg, { gates: true, branch: "factory/issue-1", base: "main" });
    expect(f).toContain("export TINYFISH_API_KEY='tf_test_key'");
  });

  test("an absent TINYFISH_API_KEY exports nothing", () => {
    const had = process.env.TINYFISH_API_KEY;
    delete process.env.TINYFISH_API_KEY;
    const f = buildMachineEnvFile(miniCfg, { gates: true, branch: "factory/issue-1", base: "main" });
    expect(f).not.toContain("TINYFISH_API_KEY");
    if (had !== undefined) process.env.TINYFISH_API_KEY = had;
  });

  test("ships the factory git identity via GIT_CONFIG_* (machine twin of the compose pass)", () => {
    const f = buildMachineEnvFile(
      miniCfg,
      { gates: true, branch: "factory/issue-1", base: "main" },
      { name: "Techa", email: "techa@example.com" }
    );
    expect(f).toContain("export GIT_CONFIG_COUNT=3");
    expect(f).toContain("export GIT_CONFIG_KEY_0=safe.directory");
    expect(f).toContain("export GIT_CONFIG_KEY_1=user.name");
    expect(f).toContain("export GIT_CONFIG_VALUE_1='Techa'");
    expect(f).toContain("export GIT_CONFIG_KEY_2=user.email");
    expect(f).toContain("export GIT_CONFIG_VALUE_2='techa@example.com'");
  });

  test("no identity available → no GIT_CONFIG lines (the template's baked identity would apply)", () => {
    const f = buildMachineEnvFile(miniCfg, { gates: true, branch: "factory/issue-1", base: "main" }, null);
    expect(f).not.toContain("GIT_CONFIG_COUNT");
  });

  test("PDF_PI_SKILLS_B64 ships a populated skills tree", () => {
    const d = mkdtempSync(join(tmpdir(), "pdfskills-"));
    writeFileSync(join(d, "demo.md"), "skill body\n");
    process.env.PDF_SKILLS_DIR = d;
    const f = buildMachineEnvFile(miniCfg, { gates: true, branch: "factory/issue-1", base: "main" });
    expect(f).toContain("export PDF_PI_SKILLS_B64=");
  });

  test("an empty skills tree ships no PDF_PI_SKILLS_B64", () => {
    process.env.PDF_SKILLS_DIR = mkdtempSync(join(tmpdir(), "pdfskills-empty-"));
    const f = buildMachineEnvFile(miniCfg, { gates: true, branch: "factory/issue-1", base: "main" });
    expect(f).not.toContain("PDF_PI_SKILLS_B64");
  });

  test("the stage driver re-materializes skills before pi runs", () => {
    expect(STAGE_DRIVER).toContain('rm -rf "$AD/skills"');
    const extIdx = STAGE_DRIVER.indexOf("PDF_PI_EXT_MAIN_B64");
    const skillsIdx = STAGE_DRIVER.indexOf("PDF_PI_SKILLS_B64");
    expect(skillsIdx).toBeGreaterThan(extIdx);
    expect(skillsIdx).toBeLessThan(STAGE_DRIVER.indexOf("PI_ARGS"));
  });

  test("pi MCP config + auth tokens ride the env channel and the driver materializes them", () => {
    const dir = mkdtempSync(join(tmpdir(), "pdfmcp-machine-"));
    const mcp = join(dir, "mcp.json");
    const auth = join(dir, "mcp-auth.json");
    writeFileSync(mcp, JSON.stringify({ mcpServers: { ui: { url: "https://ui.example/mcp", exposure: "direct" } } }));
    writeFileSync(auth, JSON.stringify({ ui: { token: "tok" } }));
    const oldMcp = process.env.PDF_PI_MCP_CONFIG;
    const oldAuth = process.env.PDF_PI_MCP_AUTH_CONFIG;
    process.env.PDF_PI_MCP_CONFIG = mcp;
    process.env.PDF_PI_MCP_AUTH_CONFIG = auth;
    try {
      const f = buildMachineEnvFile(miniCfg, { gates: true, stageName: "implement", branch: "factory/issue-1", base: "main" });
      expect(f).toMatch(/export PDF_PI_MCP_B64='[A-Za-z0-9+/=]+'/);
      expect(f).toMatch(/export PDF_PI_MCP_AUTH_B64='[A-Za-z0-9+/=]+'/);
      const m = f.match(/export PDF_PI_MCP_B64='([^']+)'/)!;
      expect(JSON.parse(Buffer.from(m[1], "base64").toString("utf8")).mcpServers.ui.url).toBe("https://ui.example/mcp");
      // non-stage env files (bootstrap/rebase/reset/scenario test) never carry MCP config or OAuth tokens
      expect(buildMachineEnvFile(miniCfg, { gates: false, branch: "factory/issue-1", base: "main" })).not.toContain("PDF_PI_MCP");
      // all-disabled servers ship nothing either
      writeFileSync(mcp, JSON.stringify({ mcpServers: { ui: { url: "https://ui.example/mcp", enabled: false } } }));
      expect(
        buildMachineEnvFile(miniCfg, { gates: true, stageName: "implement", branch: "factory/issue-1", base: "main" })
      ).not.toContain("PDF_PI_MCP");
      // hidden-only servers expose no tools, so they ship nothing either
      writeFileSync(mcp, JSON.stringify({ mcpServers: { secret: { url: "https://secret.example/mcp", exposure: "hidden" } } }));
      expect(
        buildMachineEnvFile(miniCfg, { gates: true, stageName: "implement", branch: "factory/issue-1", base: "main" })
      ).not.toContain("PDF_PI_MCP");
      // a bootstrap-style env that still needs stage-scoped secrets can opt out explicitly
      writeFileSync(mcp, JSON.stringify({ mcpServers: { ui: { url: "https://ui.example/mcp", exposure: "direct" } } }));
      expect(
        buildMachineEnvFile(miniCfg, {
          gates: false,
          stageName: "acceptance",
          mcp: false,
          branch: "factory/issue-1",
          base: "main",
        })
      ).not.toContain("PDF_PI_MCP");
      // driver materializes both before pi starts and clears stale copies first
      expect(STAGE_DRIVER).toContain('rm -f "$AD/mcp.json" "$AD/mcp-auth.json"');
      expect(STAGE_DRIVER).toContain("PDF_PI_MCP_B64");
      expect(STAGE_DRIVER).toContain("PDF_PI_MCP_AUTH_B64");
      expect(STAGE_DRIVER.indexOf("PDF_PI_MCP_B64")).toBeLessThan(STAGE_DRIVER.indexOf("PI_ARGS"));
    } finally {
      if (oldMcp === undefined) delete process.env.PDF_PI_MCP_CONFIG;
      else process.env.PDF_PI_MCP_CONFIG = oldMcp;
      if (oldAuth === undefined) delete process.env.PDF_PI_MCP_AUTH_CONFIG;
      else process.env.PDF_PI_MCP_AUTH_CONFIG = oldAuth;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the repo's own secrets ride env.sh from its 600-mode state file, per slug", () => {
    const state = mkdtempSync(join(tmpdir(), "pdfsecrets-state-"));
    mkdirSync(join(state, "repos", "toy"), { recursive: true });
    writeFileSync(join(state, "repos", "toy", "secrets.env"), "STRIPE_KEY='sk_live x'\nEMPTY=\n");
    try {
      const f = buildMachineEnvFile(miniCfg, { gates: true, branch: "factory/issue-1", base: "main" }, null, state);
      expect(f).toContain("export STRIPE_KEY='sk_live x'");
      expect(f).not.toContain("EMPTY"); // an empty value exports nothing
      // another repo's state file is invisible to this slug
      const other = buildMachineEnvFile({ ...miniCfg, slug: "other" } as RepoConfig, { gates: true, branch: "factory/issue-1", base: "main" }, null, state);
      expect(other).not.toContain("STRIPE_KEY");
      // without a stateDir the channel is inert (older call sites, tests)
      expect(buildMachineEnvFile(miniCfg, { gates: true, branch: "factory/issue-1", base: "main" }, null)).not.toContain("STRIPE_KEY");
      // an undeclared line is status-visible but never injected
      writeFileSync(join(state, "repos", "toy", "secrets.env"), "STRIPE_KEY='sk_live x'\nUNDECLARED='nope'\n");
      const strict = buildMachineEnvFile(miniCfg, { gates: true, branch: "factory/issue-1", base: "main" }, null, state);
      expect(strict).toContain("STRIPE_KEY");
      expect(strict).not.toContain("UNDECLARED");
      // plan/review are read-only and get no product secrets by default
      expect(buildMachineEnvFile(miniCfg, { gates: false, restore: true, stageName: "plan", branch: "b", base: "main" }, null, state)).not.toContain("STRIPE_KEY");
      expect(buildMachineEnvFile(miniCfg, { gates: false, restore: true, stageName: "review", branch: "b", base: "main" }, null, state)).not.toContain("STRIPE_KEY");
      expect(buildMachineEnvFile(miniCfg, { gates: true, stageName: "implement", branch: "b", base: "main" }, null, state)).toContain("STRIPE_KEY");
      expect(buildMachineEnvFile(miniCfg, { gates: false, stageName: "acceptance", branch: "b", base: "main" }, null, state)).toContain("STRIPE_KEY");
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  });

  test("bootstrap sources the env file before its script", async () => {
    process.env.GH_TOKEN = "gh_test_token";
    // LapMachine.bootstrap concatenates env + script — the fake-plane test
    // exercises it end-to-end; here we assert the script half still carries
    // the insteadOf rewrite that consumes the exported token
    const script = bootstrapScriptFor(miniCfg, "factory/issue-1");
    expect(script).toContain("GITHUB_TOKEN");
    expect(script).toContain("insteadOf");
  });

  test("bootstrap checkout base: a fresh clone lands on origin/<default> (lap semantics)", () => {
    // fresh machine → no local branch → the else arm must base at the default
    // branch (escapeSh single-quotes the branch name)
    const script = bootstrapScriptFor(miniCfg, "factory/issue-1");
    expect(script).toContain(`git checkout -q -B 'factory/issue-1' "origin/${miniCfg.default_branch}"`);
  });

  test("bootstrap from:'branch': the test bench lands on the BRANCH's tree (bi-ai-ui --test ENOENT, 2026-10-25)", () => {
    const script = bootstrapScriptFor(miniCfg, "factory/issue-1", { from: "branch" });
    expect(script).toContain("git checkout -q -B 'factory/issue-1' origin/'factory/issue-1'");
    expect(script).not.toContain(`"origin/${miniCfg.default_branch}"`);
  });

  test("web tools ride the env channel as base64 vars when the checkout carries the extension", () => {
    const f = buildMachineEnvFile(miniCfg, { gates: true, branch: "factory/issue-1", base: "main" });
    if (!extensionPresent()) return; // checkout stripped of pi-extensions → no vars, stages unchanged
    expect(f).toMatch(/export PDF_PI_EXT_MAIN_B64='[A-Za-z0-9+/=]+'/);
    // the payload decodes to the extension source (the driver materializes it)
    const m = f.match(/export PDF_PI_EXT_MAIN_B64='([^']+)'/)!;
    const src = Buffer.from(m[1], "base64").toString("utf8");
    expect(src).toContain("web_search");
  });

  test("web tools OFF for a repo → no extension vars ride the env channel", () => {
    const offCfg = {
      ...miniCfg,
      pi: { ...miniCfg.pi, web: { search: false, fetch: false } },
    } as unknown as RepoConfig;
    const f = buildMachineEnvFile(offCfg, { gates: true, branch: "factory/issue-1", base: "main" });
    expect(f).not.toContain("PDF_PI_EXT_MAIN_B64");
  });

  test("the stage driver materializes the extension into the box's pi user dir", () => {
    expect(STAGE_DRIVER).toContain("PDF_PI_EXT_MAIN_B64");
    expect(STAGE_DRIVER).toContain("$AD/extensions");
    // materialization happens BEFORE pi starts (same block as auth/models)
    const adIdx = STAGE_DRIVER.indexOf('AD="$HOME/.pi/agent"');
    const extIdx = STAGE_DRIVER.indexOf("PDF_PI_EXT_MAIN_B64");
    expect(adIdx).toBeGreaterThan(-1);
    expect(extIdx).toBeGreaterThan(adIdx);
  });
});

describe("PortForwarder", () => {
  test("starts an -N tunnel and stops it", async () => {
    const f = PortForwarder.start(conn, [8100]);
    await new Promise((r) => setTimeout(r, 300)); // give the fake ssh a moment to sleep
    await f.stop();
  });
});

describe("callPi is untouched by machine mode", () => {
  test("spawn_error for a missing binary (host paths unchanged)", async () => {
    const res = await callPi({
      binary: "/nonexistent/pi-binary-xyz",
      model: { provider: "p", model: "m" },
      prompt: "x",
      cwd: worldDir,
      timeoutMs: 5000,
    });
    expect(res.kind).toBe("provider_error");
  });
});

describe("outcomeFromRun (empty-model gate classification)", () => {
  const spec = { provider: "x", model: "y" } as any;
  const run = (stdout: string) =>
    outcomeFromRun({ code: 0, stdout, stderr: "", timedOut: false }, spec);

  test("gate failure with ZERO output tokens is a provider error — the fallback must advance", () => {
    const { outcome } = run(
      'PDFGATE=no commits ahead of base — nothing was implemented\n' +
        '{"type":"message_end","message":{"role":"assistant","content":[],"usage":{"input":1234,"output":0}}}\n'
    );
    expect(outcome.kind).toBe("provider_error");
    if (outcome.kind === "provider_error") {
      expect(outcome.error).toContain("produced no output");
      expect(outcome.error).toContain("nothing was implemented");
    }
  });

  test("gate failure with real model work stays a spawn_error (gates stop the model loop)", () => {
    const { outcome } = run(
      'PDFGATE=no commits ahead of base — nothing was implemented\n' +
        '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"I looked at it"}],"usage":{"input":500,"output":900}}}\n'
    );
    expect(outcome.kind).toBe("spawn_error");
    if (outcome.kind === "spawn_error") expect(outcome.error).toContain("machine gate failed");
  });

  test("zero output with PDFRC=0 is still the no-final-text provider error", () => {
    const { outcome } = run(
      'PDFRC=0\n' +
        '{"type":"message_end","message":{"role":"assistant","content":[],"usage":{"input":10,"output":0}}}\n'
    );
    expect(outcome.kind).toBe("provider_error");
  });
});

// ── read-only stages: the driver undoes what plan and review touch ──────────

describe("PDF_RESTORE (plan and review keep bash, the clone is reset after them)", () => {
  test("a commit, a tracked edit, untracked files and a branch switch are all undone", async () => {
    const w = stageWorld("messy_reader");
    execSync(`git -C ${w.clone} checkout -q -b factory/issue-1`); // where bootstrap leaves the clone
    const before = execSync(`git -C ${w.clone} rev-parse HEAD`).toString().trim();
    const res = await callMachineStage(conn, {
      models: stageModels(), gates: false, branch: "factory/issue-1", base: "main",
      envFile: w.envFile(false, true), prompt: "plan it", systemPrompt: "sys", timeoutMs: 60000,
    });
    expect(res.outcome.kind).toBe("ok");
    if (res.outcome.kind === "ok") expect(res.outcome.text).toContain("the plan");
    expect(execSync(`git -C ${w.clone} rev-parse --abbrev-ref HEAD`).toString().trim()).toBe("factory/issue-1");
    expect(execSync(`git -C ${w.clone} rev-parse HEAD`).toString().trim()).toBe(before);
    expect(execSync(`git -C ${w.clone} status --porcelain`).toString()).toBe("");
    expect(require("node:fs").readFileSync(join(w.clone, "README.md"), "utf8")).toBe("# toy\n");
    expect(require("node:fs").existsSync(join(w.clone, "planner-junk.txt"))).toBe(false);
    expect(require("node:fs").existsSync(join(w.clone, "newdir"))).toBe(false);
  }, 60000);

  test("without the flag (implement) the driver leaves the agent's work alone", async () => {
    const w = stageWorld("messy_reader");
    execSync(`git -C ${w.clone} checkout -q -b factory/issue-1`);
    await callMachineStage(conn, {
      models: stageModels(), gates: false, branch: "factory/issue-1", base: "main",
      envFile: w.envFile(false, false), prompt: "plan it", systemPrompt: "sys", timeoutMs: 60000,
    });
    expect(execSync(`git -C ${w.clone} rev-parse --abbrev-ref HEAD`).toString().trim()).toBe("planner-scratch");
    expect(execSync(`git -C ${w.clone} log --format=%s`).toString()).toContain("planner commit");
  }, 60000);

  test("the env file carries the flag: 1 for read-only stages, 0 otherwise", () => {
    const cfg = stageWorld("ok").cfg;
    expect(buildMachineEnvFile(cfg, { gates: false, restore: true, branch: "b", base: "main" }, null)).toContain("export PDF_RESTORE=1\n");
    expect(buildMachineEnvFile(cfg, { gates: true, branch: "b", base: "main" }, null)).toContain("export PDF_RESTORE=0\n");
  });
});
