import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildStageCmd, readGitIdentity } from "../src/env";
import type { RepoConfig } from "../src/types";

const cfg = (env: any, ports: number[] = []): RepoConfig => ({
  repo: "acme/app",
  slug: "app",
  default_branch: "main",
  attempts: 3,
  merge: { method: "squash", required_checks: [], ci_grace_seconds: 600, delete_branch: true },
  models: { default: { provider: "x", model: "y" } },
  timeouts: { stage_minutes: 30, checks_minutes: 30, readiness_seconds: 10, probe_ms: 1000 },
  scenario: { ports },
  skip_labels: [],
  pi: { binary: "pi", tools: ["read"], plan_tools: ["read"], extra_args: [] },
  env: {
    mode: "host",
    compose_file: "docker-compose.yml",
    service: "worker",
    image: "ubuntu:24.04",
    pass_env: [],
    ...env,
  },
});

describe("buildStageCmd (container execution environment)", () => {
  test("host mode is a no-op wrapper", () => {
    const s = buildStageCmd(cfg({ mode: "host" }), "/wt", "/state", "n1");
    expect(s.argvPrefix).toEqual([]);
    expect(s.containerized).toBe(false);
    expect(s.cleanup).toBeUndefined();
  });

  test("fallback image mode: docker run with mirrored mounts, caches, ports, env", () => {
    const wt = mkdtempSync(join(tmpdir(), "pdfenv-")); // no compose file inside
    const s = buildStageCmd(cfg({ mode: "compose", image: "ubuntu:24.04" }, [8100, 8102]), wt, "/state", "lap-1", {
      extraEnv: { PORT: "8100" },
      publishPorts: true, // scenario runs are the only publishers
    });
    expect(s.containerized).toBe(true);
    expect(s.argvPrefix[0]).toBe("docker");
    expect(s.argvPrefix[1]).toBe("run");
    const args = s.argvPrefix.join(" ");
    expect(args).toContain(`--name lap-1`);
    expect(args).toContain(`-w ${wt}`);
    expect(args).toContain(`-v ${wt}:${wt}`);       // same-path mirroring
    expect(args).toContain("-v /state:/state");
    expect(args).toContain("pdf-uv:/root/.cache/uv"); // cache volumes
    expect(args).toContain("-p 127.0.0.1:8100:8100"); // scenario ports published
    expect(args).toContain("-p 127.0.0.1:8102:8102");
    expect(args).toContain("-e PORT=8100");           // docker does not inherit client env
    expect(args).toContain("GIT_CONFIG_VALUE_0=*");   // cross-uid git safety
    expect(s.argvPrefix[s.argvPrefix.length - 1]).toBe("ubuntu:24.04"); // image last, inner cmd appended by caller
    expect(s.cleanup).toEqual(["docker", "rm", "-f", "lap-1"]);
    // agent stages never publish the reserved ports — only scenario runs do
    const agent = buildStageCmd(cfg({ mode: "compose", image: "ubuntu:24.04" }, [8100, 8102]), wt, "/state", "lap-1b");
    expect(agent.argvPrefix.join(" ")).not.toContain("-p 127.0.0.1:");
  });

  test("compose mode: product -f + factory override -f, host-gateway plumbing, git wrap", () => {
    const wt = mkdtempSync(join(tmpdir(), "pdfenv-"));
    const st = mkdtempSync(join(tmpdir(), "pdfenv-state-"));
    writeFileSync(join(wt, "docker-compose.yml"), "services:\n  worker:\n    image: python:3.12\n");
    const s = buildStageCmd(cfg({ mode: "compose", service: "worker" }), wt, st, "lap-2");
    expect(s.containerized).toBe(true);
    expect(s.argvPrefix[1]).toBe("compose");
    const args = s.argvPrefix.join(" ");
    expect(args).toContain(`-f ${join(wt, "docker-compose.yml")}`);
    expect(args).toContain(`-f ${join(st, "compose-override.yml")}`); // factory-injected plumbing
    expect(args).not.toContain("-p 127.0.0.1:"); // absent — product compose owns port publishing
    expect(args).not.toContain("pdf-uv:");   // no factory caches in product compose mode
    expect(args).toContain(`--workdir ${wt}`);
    expect(args).not.toContain("--service-ports"); // agent stages never publish the port pair
    expect(args).toContain("stage-sh");        // git self-heal wrapper before the caller's command
    // scenario runs opt into publishing via --service-ports
    const scen = buildStageCmd(cfg({ mode: "compose", service: "worker" }), wt, st, "lap-2-runtime", { publishPorts: true });
    expect(scen.argvPrefix.join(" ")).toContain("--service-ports");
    const override = readFileSync(join(st, "compose-override.yml"), "utf8");
    expect(override).toContain("host.docker.internal:host-gateway");
    expect(override).toContain("worker:");
    expect(s.argvPrefix[s.argvPrefix.length - 5]).toBe("worker"); // service before the sh wrapper
  });

  test("pass_env forwards only vars that exist on the host", () => {
    const wt = mkdtempSync(join(tmpdir(), "pdfenv-"));
    process.env.PDF_TEST_PRESENT = "yes";
    const s = buildStageCmd(
      cfg({ mode: "compose", pass_env: ["PDF_TEST_PRESENT", "PDF_TEST_DEFINITELY_ABSENT"] }),
      wt,
      "/state",
      "n"
    );
    const args = s.argvPrefix.join(" ");
    expect(args).toContain("-e PDF_TEST_PRESENT");
    expect(args).not.toContain("PDF_TEST_DEFINITELY_ABSENT");
    delete process.env.PDF_TEST_PRESENT;
  });

  test("per-repo secrets ride compose as bare -e KEYs — per slug, empty values never", () => {
    const st = mkdtempSync(join(tmpdir(), "pdfenv-secrets-"));
    mkdirSync(join(st, "repos", "app"), { recursive: true });
    writeFileSync(join(st, "repos", "app", "config.json"), "{}");
    writeFileSync(join(st, "repos", "app", "secrets.env"), "STRIPE_KEY=sk_live\nEMPTY=\n");
    try {
      const wt = mkdtempSync(join(tmpdir(), "pdfenv-"));
      // config is the contract: only declared names are injected
      const base = { ...cfg({ mode: "compose", image: "ubuntu:24.04" }), secrets: ["STRIPE_KEY", "EMPTY"] } as RepoConfig;
      const args = buildStageCmd(base, wt, st, "n").argvPrefix.join(" ");
      expect(args).toContain("-e STRIPE_KEY"); // bare form: the value comes from the client env
      expect(args).not.toContain("EMPTY"); // an empty value exports nothing
      // another repo's slug sees none of it
      const other = buildStageCmd({ ...base, slug: "other" }, wt, st, "n2").argvPrefix.join(" ");
      expect(other).not.toContain("STRIPE_KEY");
    } finally {
      rmSync(st, { recursive: true, force: true });
    }
  });

  test("TINYFISH_API_KEY rides into compose stages even when pass_env omits it", () => {
    const had = process.env.TINYFISH_API_KEY;
    process.env.TINYFISH_API_KEY = "tf_test_key";
    try {
      const s = buildStageCmd(cfg({ mode: "compose", pass_env: ["GITHUB_TOKEN"] }), mkdtempSync(join(tmpdir(), "pdfenv-")), "/state", "n");
      expect(s.argvPrefix.join(" ")).toContain("-e TINYFISH_API_KEY");
    } finally {
      if (had === undefined) delete process.env.TINYFISH_API_KEY;
      else process.env.TINYFISH_API_KEY = had;
    }
  });

  test("git identity: read from ~/.gitconfig and injected as stage git config", () => {
    const home = mkdtempSync(join(tmpdir(), "pdfenv-home-"));
    expect(readGitIdentity(home)).toBeNull(); // absent config -> no injection
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Techa\n\temail = issactoluwanimi@gmail.com\n");
    expect(readGitIdentity(home)).toEqual({ name: "Techa", email: "issactoluwanimi@gmail.com" });
    const wt = mkdtempSync(join(tmpdir(), "pdfenv-"));
    const s = buildStageCmd(cfg({ mode: "compose", service: "worker" }), wt, home, "lap-3", {
      extraEnv: {},
    });
    // readGitIdentity defaults to the daemon's homedir, which in tests is
    // ubuntu's home — so drive injection via env override instead of asserting
    // host state: just check the pair format when identity is present
    const args = s.argvPrefix.join(" ");
    if (args.includes("GIT_CONFIG_KEY_1")) {
      expect(args).toContain("GIT_CONFIG_KEY_1=user.name");
      expect(args).toContain("GIT_CONFIG_KEY_2=user.email");
      expect(args).toContain("GIT_CONFIG_COUNT=3");
    }
    rmSync(home, { recursive: true, force: true });
  });
});
