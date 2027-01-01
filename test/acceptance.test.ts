import { describe, expect, test, afterAll } from "bun:test";
import { execSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupWorlds, FAKE_REPO_DIR, FakeGh, FakeMachine, makeMachineWorld, type World } from "./world";
import { e2eSuiteExists, prdPath, readAcceptanceState, acceptanceRunsToday, recordAcceptanceRun, writeAcceptanceState, readPrd } from "../src/acceptance-state";
import { parseAcceptanceVerdict, parseE2eReport, parseE2eRunOutput, e2eRunCommand, runPrdAcceptance, buildAcceptancePrompt, hostToolchainDir, boxToolchainDir, acceptanceSuiteEnv, collectSuiteFromBox, collectFromHostDir, BOX_AUTHORING_ROOTS, tourRoutesFor, loadScreensConfig, captureTour, buildTourScript, runSuiteInLane, bootAcceptanceMachine, runTourSetup, validateAuthoredSuite, authoredSuiteListScript, E2E_CONFIG_SHAPE } from "../src/stages/acceptance";
import { parsePentheraReport, findingsAboveFloor, runSecurityScan, mayFileSecurityFindings, pentheraSpec } from "../src/security";
import { fileFactoryIssues } from "../src/fileissues";
import { maybeDrainAcceptance, openIssuesAllDeferred, runPostMergeExtras } from "../src/postmerge";
import { runVerify } from "../src/stages/verify";
import { BOX_SUITE_DIR } from "../src/stages/acceptance";
import { evidenceComment } from "../src/notify";
import { reapOrphanMachines, opsBake } from "../src/ops";
import { browserBakeScript, hostToolsScript } from "../src/browserbake";
import { parseRepoConfig } from "../src/config";
import { ensureSource, uncommitted } from "../src/gitws";
import { GIT_ID } from "./world";
import type { CallStageFn } from "../src/tick";
import type { EvidenceBundle } from "../src/evidence";

/* Real captured shapes (docs/development.md boundary rule): penthera 2.4.0's
 * -o report and e2e 0.23.1's report.json, captured live on 2026-11-13 — the
 * parsers below are judged against THESE, never invented wire shapes. */
const pentheraFixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "penthera-report.json"), "utf8"));
const e2ePassFixture = readFileSync(join(import.meta.dir, "fixtures", "e2e-report-pass.json"), "utf8");
const e2eFailFixture = readFileSync(join(import.meta.dir, "fixtures", "e2e-report-fail.json"), "utf8");

const silence = () => ({ out: () => {}, err: () => {} });

/** the walk tests boot real git + python servers — bun's 5 s default is too tight */
const slowTest = (name: string, fn: () => Promise<void> | void) => test(name, fn, 60_000);

afterAll(() => cleanupWorlds());

// ── verdict + report parsers ────────────────────────────────────────────────

describe("parseAcceptanceVerdict (lenient, fail closed)", () => {
  test("DELIVERED with no GAPS section", () => {
    const v = parseAcceptanceVerdict("I walked every deliverable.\n\nVERDICT: DELIVERED");
    expect(v.delivered).toBe(true);
    expect(v.gaps).toEqual([]);
  });
  test("GAPS lines with severity, default major", () => {
    const v = parseAcceptanceVerdict(
      "GAPS:\n- home page :: /about is missing :: major :: loaded /\n- sort order :: newest first not applied :: minor :: clicked header\nVERDICT: GAPS"
    );
    expect(v.delivered).toBe(false);
    expect(v.gaps.length).toBe(2);
    expect(v.gaps[0].severity).toBe("major");
    expect(v.gaps[1].severity).toBe("minor");
    expect(v.gaps[1].repro).toBe("clicked header");
  });
  test("a missing severity defaults to major (a mislabeled minor would silently defer)", () => {
    const v = parseAcceptanceVerdict("GAPS:\n- thing :: broken\nVERDICT: GAPS");
    expect(v.gaps[0].severity).toBe("major");
  });
  test("a markdown heading ends the GAPS section", () => {
    const v = parseAcceptanceVerdict("GAPS:\n- a :: b :: major\n## Notes\nsome prose\nVERDICT: GAPS");
    expect(v.gaps.length).toBe(1);
  });
  test("neither marker → delivered null (fail closed, nothing filed)", () => {
    expect(parseAcceptanceVerdict("the product seems fine I guess").delivered).toBeNull();
    expect(parseAcceptanceVerdict("").delivered).toBeNull();
  });
  test("gaps listed before a DELIVERED claim stay gaps (fail-safe: a verdict cannot undo filed gaps)", () => {
    const v = parseAcceptanceVerdict("GAPS:\n- old :: thing :: major\nafter a second look:\nVERDICT: DELIVERED");
    expect(v.delivered).toBe(false);
    expect(v.gaps.length).toBe(1);
  });
  test("a verdict line placed FIRST does not hide GAPS bullets that follow it", () => {
    const v = parseAcceptanceVerdict("VERDICT: DELIVERED\n\nGAPS:\n- auth :: login page never built :: major :: POST /login 404s");
    expect(v.delivered).toBe(false);
    expect(v.gaps.length).toBe(1);
  });
  test("VERDICT: GAPS with no parsable bullets fails and files nothing", () => {
    const v = parseAcceptanceVerdict("hard to express\nVERDICT: GAPS");
    expect(v.delivered).toBe(false);
    expect(v.gaps).toEqual([]);
  });
});

describe("parseE2eReport (captured e2e 0.23.1 shapes)", () => {
  test("passing report", () => {
    const r = parseE2eReport(e2ePassFixture)!;
    expect(r).not.toBeNull();
    expect(r.status).toBe("passed");
    expect(r.passed).toBe(1);
    expect(r.failed).toBe(0);
    expect(r.failures).toEqual([]);
  });
  test("failing report carries the failed test + its error", () => {
    const r = parseE2eReport(e2eFailFixture)!;
    expect(r.status).toBe("blocked"); // e2e's status when the app never came up
    expect(r.failed).toBe(1);
    expect(r.failures.length).toBe(1);
    expect(r.failures[0].file).toBe("tests/example.e2e.ts");
    expect(r.failures[0].testId).toContain("app%20opens");
  });
  test("garbage → null (the runner fails closed too)", () => {
    expect(parseE2eReport("not json")).toBeNull();
    expect(parseE2eReport(JSON.stringify({ run: {} }))).toBeNull();
  });
  test("the failed attempt's screenshot artifact survives parsing (evidence layer)", () => {
    const r = parseE2eReport(e2eFailFixture)!;
    expect(r.tests.length).toBe(1);
    expect(r.tests[0].status).toBe("failed");
    expect(r.tests[0].attempts).toBe(1);
    expect(r.tests[0].durationMs).toBeGreaterThan(0);
    expect(r.artifacts.length).toBe(1);
    expect(r.artifacts[0].kind).toBe("screenshot");
    expect(r.artifacts[0].path).toContain("screenshots/001-failure.png");
    expect(r.artifacts[0].testId).toContain("app%20opens");
    expect(r.artifacts[0].size).toBeGreaterThan(0);
    expect(r.artifacts[0].sha256).toMatch(/^[a-f0-9]{64}$/);
  });
  test("the passing report still yields per-test rows (the PR table)", () => {
    const r = parseE2eReport(e2ePassFixture)!;
    expect(r.tests.length).toBe(1);
    expect(r.tests[0].status).toBe("passed");
    expect(r.artifacts).toEqual([]);
  });
});

describe("parseE2eRunOutput (the framed in-box report)", () => {
  test("rc line + base64 report", () => {
    const b64 = Buffer.from(e2ePassFixture).toString("base64");
    const out = `some noise\nPDFE2ERC=0\n${b64}\n`;
    const { rc, report } = parseE2eRunOutput(out);
    expect(rc).toBe(0);
    expect(report?.status).toBe("passed");
  });
  test("no report marker → null report", () => {
    const { rc, report } = parseE2eRunOutput("PDFE2ERC=1\nPDFE2ENOREPORT");
    expect(rc).toBe(1);
    expect(report).toBeNull();
  });
  test("collection failures carry the runner log tail (ANSI stripped, framing respected)", () => {
    const out = [
      "PDFE2ERC=2",
      "PDFE2ENOREPORT",
      "PDFE2ELOGBEGIN",
      "\x1b[31m ERROR \x1b[0m configuration error NO_TESTS (collection)",
      'no test file matched "tests/**/*.e2e.ts" under /tmp/pdf-e2e-suite',
      "PDFE2ELOGEND",
      "trailing noise after the frame",
    ].join("\n");
    const { rc, report, logTail } = parseE2eRunOutput(out);
    expect(rc).toBe(2);
    expect(report).toBeNull();
    expect(logTail).toContain("NO_TESTS (collection)");
    expect(logTail).toContain("no test file matched");
    expect(logTail).not.toContain("\x1b[");
    expect(logTail).not.toContain("trailing noise");
  });
  test("a long base64-ish line inside the log tail cannot impersonate the report", () => {
    const fakeB64 = "A".repeat(200);
    const out = `PDFE2ERC=2\nPDFE2ENOREPORT\nPDFE2ELOGBEGIN\n${fakeB64}\nPDFE2ELOGEND\n`;
    const { report } = parseE2eRunOutput(out);
    expect(report).toBeNull();
  });
  test("no report + a log tail → the summary names the cause", () => {
    // summarizeE2e rides the logTail so the RECEIPT names NO_TESTS, not just "unparsable"
    const cmd = e2eRunCommand({ suiteDir: "/s", toolchainDir: "/t", inBox: true });
    expect(cmd).toContain("PDFE2ELOGBEGIN");
    expect(cmd).toContain("tail -c 1500 run.log");
  });
});

describe("runSuiteInLane box lane (per-file image fetch, not a stdout tar)", () => {
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  const frame = () => `PDFE2ERC=0\n${Buffer.from(e2eFailFixture).toString("base64")}\nPDFE2ELOGBEGIN\nok\nPDFE2ELOGEND`;

  test("fetches each reported screenshot with its own call and stores it", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "pdfboxev-"));
    try {
      let fetches = 0;
      const machineBash = async (script: string) => {
        if (script.includes("npx --no-install e2e run")) return { code: 0, stdout: frame(), stderr: "", timedOut: false };
        if (script.includes("SIZE:")) {
          fetches++;
          return { code: 0, stdout: `SIZE:${png.length}\n${png.toString("base64")}`, stderr: "", timedOut: false };
        }
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      };
      const r = await runSuiteInLane({
        lane: "box",
        port: 1,
        suiteDir: "/tmp/pdf-e2e-suite",
        timeoutMs: 1_000,
        machineBash: machineBash as any,
        evidence: { runDir },
      });
      expect(fetches).toBe(1);
      expect(r.evidenceArtifacts?.length).toBe(1);
      expect(r.evidenceArtifacts![0].storedPath).toContain("001-001-failure.png");
      expect(existsSync(join(runDir, r.evidenceArtifacts![0].storedPath!))).toBe(true);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  test("an oversized box image is skipped with a note, not a transport error", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "pdfboxev-"));
    try {
      const machineBash = async (script: string) => {
        if (script.includes("npx --no-install e2e run")) return { code: 0, stdout: frame(), stderr: "", timedOut: false };
        if (script.includes("SIZE:")) return { code: 0, stdout: "SIZE:9999999\n", stderr: "", timedOut: false };
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      };
      const r = await runSuiteInLane({
        lane: "box",
        port: 1,
        suiteDir: "/tmp/pdf-e2e-suite",
        timeoutMs: 1_000,
        machineBash: machineBash as any,
        evidence: { runDir },
      });
      expect(r.evidenceArtifacts).toEqual([]);
      expect(r.evidenceNotes?.join("\n")).toContain("oversized");
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });
});

describe("e2eRunCommand (the suite runner both lanes share)", () => {
  test("host lane: APP_URL from $PORT, toolchain symlink, browsers beside the toolchain", () => {
    const cmd = e2eRunCommand({ suiteDir: "/state/repos/t/e2e", toolchainDir: hostToolchainDir(), inBox: false });
    expect(cmd).toContain('export APP_URL="http://127.0.0.1:$PORT"');
    expect(cmd).toContain("ln -sfn");
    expect(cmd).toContain("npx --no-install e2e run");
    // BOTH lanes point at the toolchain-browsers dir — the host-tools install
    // and the Docker bake put browsers there; the default cache is never relied on
    expect(cmd).toContain(`PLAYWRIGHT_BROWSERS_PATH=${hostToolchainDir()}-browsers`);
    expect(cmd).toContain("PDFE2ERC=");
  });
  test("in-box lane: the box toolchain path rides explicitly", () => {
    const cmd = e2eRunCommand({ suiteDir: "/tmp/pdf-e2e-suite", toolchainDir: boxToolchainDir(), inBox: true });
    expect(cmd).toContain(`PLAYWRIGHT_BROWSERS_PATH=${boxToolchainDir()}-browsers`);
  });
  test("both lanes read the report and log frames; images are fetched per-file, never as a stdout tar", () => {
    const cmd = e2eRunCommand({ suiteDir: "/s", toolchainDir: "/t", inBox: false });
    expect(cmd).toContain("PDFE2ERC=");
    expect(cmd).toContain("PDFE2ELOGBEGIN");
    expect(cmd).not.toContain("PDFE2EARTIFACTS");
  });
});

describe("success tour (curated routes + probe paths)", () => {
  test("curated first, probe paths and readiness after, `/` last, deduped", () => {
    const state = mkdtempSync(join(tmpdir(), "pdftour-"));
    try {
      mkdirSync(join(state, "repos", "toy"), { recursive: true });
      writeFileSync(
        join(state, "repos", "toy", "screens.json"),
        JSON.stringify([{ name: "checkout", path: "/checkout", wait_for: "main" }])
      );
      const cfg = parseRepoConfig({ repo: "acme/toy", models: { default: { provider: "x", model: "y" } } }, "t");
      const spec = {
        name: "runtime",
        port: 1,
        start: "true",
        probes: [
          { id: "h", description: "", command: "curl -s http://127.0.0.1:$PORT/health", expect: "200" },
          { id: "c", description: "", command: "curl -s http://127.0.0.1:${PORT}/checkout", expect: "200" },
        ],
        readiness_path: "/ready",
      };
      const routes = tourRoutesFor(cfg, state, spec as any);
      expect(routes.map((r) => r.path)).toEqual(["/checkout", "/health", "/ready", "/"]);
      expect(routes[0].wait_for).toBe("main");

      const capped = parseRepoConfig(
        { repo: "acme/toy", models: { default: { provider: "x", model: "y" } }, acceptance: { screens_max: 2 } },
        "t"
      );
      expect(tourRoutesFor(capped, state, spec as any).length).toBe(2);
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  });

  test("a curated path outside `/` is ignored; `/` is always present", () => {
    const state = mkdtempSync(join(tmpdir(), "pdftour-"));
    try {
      mkdirSync(join(state, "repos", "toy"), { recursive: true });
      writeFileSync(join(state, "repos", "toy", "screens.json"), JSON.stringify([{ path: "https://evil.example/x" }]));
      const cfg = parseRepoConfig({ repo: "acme/toy", models: { default: { provider: "x", model: "y" } } }, "t");
      expect(tourRoutesFor(cfg, state).map((r) => r.path)).toEqual(["/"]);
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  });

  test("object form carries an auth setup script plus routes; legacy array still loads", () => {
    const state = mkdtempSync(join(tmpdir(), "pdftour-"));
    try {
      mkdirSync(join(state, "repos", "toy"), { recursive: true });
      writeFileSync(
        join(state, "repos", "toy", "screens.json"),
        JSON.stringify({
          setup: 'agent-browser open "$BASE_URL/dev-login"',
          routes: [{ name: "dashboard", path: "/dashboard", wait_for: "main" }],
        })
      );
      const cfg = parseRepoConfig({ repo: "acme/toy", models: { default: { provider: "x", model: "y" } } }, "t");
      const loaded = loadScreensConfig(state, "toy");
      expect(loaded.setup).toContain("/dev-login");
      expect(loaded.routes.map((r) => r.path)).toEqual(["/dashboard"]);
      expect(tourRoutesFor(cfg, state).map((r) => r.path)).toEqual(["/dashboard", "/"]);

      writeFileSync(join(state, "repos", "toy", "screens.json"), JSON.stringify([{ name: "home", path: "/home" }]));
      expect(loadScreensConfig(state, "toy").setup).toBeUndefined();
      expect(loadScreensConfig(state, "toy").routes.map((r) => r.path)).toEqual(["/home"]);
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  });
});

describe("captureTour (evidence only, never a gate)", () => {
  test("tour script never embeds credentials without a setup; host setup stays env-only, box setup scopes declared secrets", () => {
    const planned = [{ route: { name: "home", path: "/" }, file: "01-home.png", viewport: "desktop" as const }];
    const base = { baseUrl: "http://127.0.0.1:3000", dir: "/tmp/t", planned, setupEnv: { STRIPE_KEY: "sk_live_secret" } };
    for (const lane of ["host", "box"] as const) {
      const noSetup = buildTourScript({ ...base, lane });
      expect(noSetup).not.toContain("export ");
      expect(noSetup).not.toContain("STRIPE_KEY");
    }
    const host = buildTourScript({ ...base, lane: "host", setup: "echo hi" });
    expect(host).toContain("bash -e -c 'echo hi'");
    expect(host).not.toContain("export ");
    expect(host).not.toContain("STRIPE_KEY");
    const box = buildTourScript({
      ...base,
      lane: "box",
      setup: "echo hi",
      setupEnv: {
        STRIPE_KEY: "sk_live_secret",
        "BAD-NAME": "x",
        BASE_URL: "http://evil.example",
        PORT: "9999",
      },
    });
    expect(box).toContain(
      "( export STRIPE_KEY='sk_live_secret'; export BASE_URL='http://127.0.0.1:3000'; export PORT='3000'; bash -e -c 'echo hi' )"
    );
    expect(box).not.toContain("BAD-NAME");
    expect(box).not.toContain("evil.example");
    expect(box).not.toContain("9999");
    expect(box).not.toContain("XDG_");
  });

  const fakeBrowser = (dir: string) => {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const p = join(bin, "agent-browser");
    writeFileSync(
      p,
      [
        "#!/bin/bash",
        // a real PNG signature: the evidence gate sniffs magic bytes
        'if [ "$1" = "screenshot" ]; then mkdir -p "$(dirname "$2")"; printf "\\x89PNG\\r\\n\\x1a\\n" > "$2"; fi',
        "exit 0",
      ].join("\n")
    );
    chmodSync(p, 0o755);
    return bin;
  };

  test("host lane writes one file per route through agent-browser", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdftourrun-"));
    try {
      const bin = fakeBrowser(dir);
      const outDir = join(dir, "tour");
      const r = await captureTour({
        routes: [
          { name: "home", path: "/" },
          { name: "health", path: "/health" },
        ],
        baseUrl: "http://127.0.0.1:3000",
        outDir,
        lane: "host",
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: process.env.HOME ?? "/tmp" },
        fullPage: true,
      });
      expect(r.note).toBeUndefined();
      expect(r.shots.map((s) => s.path)).toEqual(["tour/01-home.png", "tour/02-health.png"]);
      // outDir IS the tour dir; manifest paths are run-relative ("tour/…")
      expect(r.shots.every((s) => existsSync(join(outDir, s.path.replace(/^tour\//, ""))))).toBe(true);
      expect(r.shots[0].bytes).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("mobile adds a second shot per route", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdftourrun-"));
    try {
      const bin = fakeBrowser(dir);
      const outDir = join(dir, "tour");
      const r = await captureTour({
        routes: [{ name: "home", path: "/" }],
        baseUrl: "http://127.0.0.1:3000",
        outDir,
        lane: "host",
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: process.env.HOME ?? "/tmp" },
        mobile: true,
      });
      expect(r.shots.map((s) => s.viewport)).toEqual(["desktop", "mobile"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("no agent-browser → a note, never a throw", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdftourrun-"));
    try {
      const r = await captureTour({
        routes: [{ name: "home", path: "/" }],
        baseUrl: "http://127.0.0.1:3000",
        outDir: join(dir, "tour"),
        lane: "host",
        // a PATH that finds bash/coreutils but not agent-browser
        env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp" },
      });
      expect(r.shots).toEqual([]);
      expect(r.note).toContain("agent-browser is not installed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("setup runs before shots with BASE_URL/PORT + declared secrets only; a failing setup fails the tour", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdftourrun-"));
    try {
      const bin = fakeBrowser(dir);
      const outDir = join(dir, "tour");
      const marker = join(dir, "setup.txt");
      const ok = await captureTour({
        routes: [{ name: "dashboard", path: "/dashboard" }],
        baseUrl: "http://127.0.0.1:4321",
        outDir,
        lane: "host",
        env: {
          PATH: `${bin}:/usr/bin:/bin`,
          HOME: process.env.HOME ?? "/tmp",
          OPENROUTER_API_KEY: "sk-or-pass-env-secret",
          GITHUB_TOKEN: "ghp_factory_secret",
        },
        setupEnv: { TOUR_SENTINEL: "yes", BASE_URL: "http://evil.example", PORT: "9999" },
        setup: `printf '%s|%s|%s|%s' "$BASE_URL" "$PORT" "$TOUR_SENTINEL" "\${OPENROUTER_API_KEY:-missing}" > ${marker}`,
      });
      expect(ok.note).toBeUndefined();
      expect(ok.shots.length).toBe(1);
      expect(readFileSync(marker, "utf8")).toBe("http://127.0.0.1:4321|4321|yes|missing");

      const failed = await captureTour({
        routes: [{ name: "dashboard", path: "/dashboard" }],
        baseUrl: "http://127.0.0.1:4321",
        outDir: join(dir, "tour2"),
        lane: "host",
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: process.env.HOME ?? "/tmp" },
        setup: "exit 3",
      });
      expect(failed.shots).toEqual([]);
      expect(failed.note).toContain("tour setup failed");
      expect(failed.note).toContain("exit 3");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("setup failure surfaces its stderr/stdout tail with declared secrets redacted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdftourrun-"));
    try {
      const bin = fakeBrowser(dir);
      const failed = await captureTour({
        routes: [{ name: "dashboard", path: "/dashboard" }],
        baseUrl: "http://127.0.0.1:4321",
        outDir: join(dir, "tour"),
        lane: "host",
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: process.env.HOME ?? "/tmp" },
        setupEnv: { TOUR_TOKEN: "s3cr3t-token-value" },
        setup: `echo "login rejected token=s3cr3t-token-value" >&2; exit 7`,
      });
      expect(failed.shots).toEqual([]);
      expect(failed.note).toContain("tour setup failed");
      expect(failed.note).toContain("exit 7");
      expect(failed.note).toContain("login rejected token=***");
      expect(failed.note).not.toContain("s3cr3t-token-value");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runTourSetup validates with the same sandboxed env and reports failures", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdftoursetup-"));
    try {
      const bin = fakeBrowser(dir);
      const ok = await runTourSetup({
        baseUrl: "http://127.0.0.1:4321",
        lane: "host",
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: process.env.HOME ?? "/tmp" },
        setupEnv: { TOUR_TOKEN: "declared-secret" },
        setup: `test "$BASE_URL" = "http://127.0.0.1:4321" && test "$TOUR_TOKEN" = "declared-secret"`,
      });
      expect(ok).toEqual({ ok: true });

      const bad = await runTourSetup({
        baseUrl: "http://127.0.0.1:4321",
        lane: "host",
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: process.env.HOME ?? "/tmp" },
        setup: `echo "cannot find login form" >&2; exit 9`,
      });
      expect(bad.ok).toBe(false);
      expect(bad.detail).toContain("exit 9");
      expect(bad.detail).toContain("cannot find login form");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("box setup receives the same declared-secret + coordinate env, never host env", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdftourrun-"));
    try {
      const outDir = join(dir, "tour");
      let seen = "";
      const r = await captureTour({
        routes: [{ name: "dashboard", path: "/dashboard" }],
        baseUrl: "http://127.0.0.1:4321",
        outDir,
        lane: "box",
        env: { OPENROUTER_API_KEY: "sk-or-host-secret" },
        setupEnv: { TOUR_SENTINEL: "yes", BASE_URL: "http://evil.example", PORT: "9999" },
        setup: `printf '%s|%s|%s' "$BASE_URL" "$PORT" "$TOUR_SENTINEL"`,
        machineBash: async (script) => {
          if (script.includes("TOUR_SETUP_FAILED")) seen = script;
          return { code: 0, stdout: "", stderr: "", timedOut: false };
        },
      });
      expect(seen).toContain(
        "export TOUR_SENTINEL='yes'; export BASE_URL='http://127.0.0.1:4321'; export PORT='4321'; bash -e -c"
      );
      expect(seen).not.toContain("OPENROUTER_API_KEY");
      expect(seen).not.toContain("evil.example");
      expect(r.shots).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("acceptanceSuiteEnv (agent-authored code runs under the allowlist)", () => {
  test("bootAcceptanceMachine's bootstrap env never carries MCP config or OAuth tokens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdfacceptmcp-"));
    const mcp = join(dir, "mcp.json");
    const auth = join(dir, "mcp-auth.json");
    writeFileSync(mcp, JSON.stringify({ mcpServers: { ui: { url: "https://ui.example/mcp", exposure: "direct" } } }));
    writeFileSync(auth, JSON.stringify({ ui: { token: "tok" } }));
    const oldMcp = process.env.PDF_PI_MCP_CONFIG;
    const oldAuth = process.env.PDF_PI_MCP_AUTH_CONFIG;
    process.env.PDF_PI_MCP_CONFIG = mcp;
    process.env.PDF_PI_MCP_AUTH_CONFIG = auth;
    try {
      let captured = "";
      const machine = {
        name: "fake",
        issue: 0,
        ensure: async () => {},
        bash: async (script: string) => {
          captured = script;
          return { code: 0, stdout: "BOOTSTRAP_OK\n", stderr: "", timedOut: false };
        },
        bootstrap: async () => {},
        callStage: async () => {
          throw new Error("unused");
        },
        destroy: async () => {},
      };
      const cfg = parseRepoConfig({ repo: "acme/toy", models: { default: { provider: "x", model: "y" } } }, "t");
      await bootAcceptanceMachine(cfg, machine as any);
      expect(captured).toContain("BOOTSTRAP_OK");
      expect(captured).toContain("export PI_BIN=");
      expect(captured).not.toContain("PDF_PI_MCP");
    } finally {
      if (oldMcp === undefined) delete process.env.PDF_PI_MCP_CONFIG;
      else process.env.PDF_PI_MCP_CONFIG = oldMcp;
      if (oldAuth === undefined) delete process.env.PDF_PI_MCP_AUTH_CONFIG;
      else process.env.PDF_PI_MCP_AUTH_CONFIG = oldAuth;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a factory service secret never reaches the suite's environment", () => {
    process.env.PDF_SENTINEL_FACTORY_SECRET = "topsecret";
    process.env.PDF_SENTINEL_PASS_RIDES = "explicitly-forwarded";
    try {
      const cfg = parseRepoConfig({ repo: "acme/toy", models: { default: { provider: "x", model: "y" } }, env: { pass_env: ["PDF_SENTINEL_PASS_RIDES"] } }, "t");
      const env = acceptanceSuiteEnv(cfg);
      expect(env.PDF_SENTINEL_FACTORY_SECRET).toBeUndefined();
      expect(env.PDF_SENTINEL_PASS_RIDES).toBe("explicitly-forwarded");
      expect(env.PATH).toBeTruthy();
      expect(env.HOME).toBeTruthy();
    } finally {
      delete process.env.PDF_SENTINEL_FACTORY_SECRET;
      delete process.env.PDF_SENTINEL_PASS_RIDES;
    }
  });
});

// ── factory-side state ──────────────────────────────────────────────────────

describe("acceptance state (prd.md, generation, daily cap, suite detection)", () => {
  const dir = mkdtempSync(join(tmpdir(), "pdfacc-"));

  test("opsPrdSet-backed helpers: store, read, gen bump", () => {
    expect(readPrd(dir, "toy")).toBeNull();
    expect(e2eSuiteExists(dir, "toy")).toBe(false);
    writeAcceptanceState(dir, "toy", { gen: 3 });
    const st = readAcceptanceState(dir, "toy");
    expect(st.gen).toBe(3);
    // prd.md stored under repos/<slug>/ — outside the repo by contract
    mkdirSync(join(dir, "repos", "toy"), { recursive: true });
    writeFileSync(prdPath(dir, "toy"), "# PRD\n\nDeliverable one.\n");
    expect(readPrd(dir, "toy")!.startsWith("# PRD")).toBe(true);
  });

  test("suite detection: config alone is not a suite", () => {
    const suiteDir = join(dir, "repos", "toy", "e2e");
    mkdirSync(suiteDir, { recursive: true });
    writeFileSync(join(suiteDir, "e2e.config.ts"), "export default {};");
    expect(e2eSuiteExists(dir, "toy")).toBe(false); // zero tests = vacuous pass, refused
    writeFileSync(join(suiteDir, "home.e2e.ts"), "test('home', async () => {});");
    expect(e2eSuiteExists(dir, "toy")).toBe(true);
    // nested test dirs count too
    rmSync(join(suiteDir, "home.e2e.ts"));
    mkdirSync(join(suiteDir, "tests"), { recursive: true });
    writeFileSync(join(suiteDir, "tests", "home.e2e.ts"), "test('home', async () => {});");
    expect(e2eSuiteExists(dir, "toy")).toBe(true);
  });

  test("daily run counter: records per UTC day, the trigger reads it", () => {
    expect(acceptanceRunsToday(dir, "toy")).toBe(0);
    recordAcceptanceRun(dir, "toy");
    recordAcceptanceRun(dir, "toy");
    expect(acceptanceRunsToday(dir, "toy")).toBe(2);
    // surviving a corrupted state file must not freeze the trigger
    writeFileSync(join(dir, "repos", "toy", "acceptance.json"), "{oops");
    expect(readAcceptanceState(dir, "toy").gen).toBe(0);
  });
});

// ── security scan (penthera) ────────────────────────────────────────────────

describe("penthera report parsing (captured 2.4.0 shape)", () => {
  test("the fixture's findings and brief", () => {
    const r = parsePentheraReport(JSON.stringify(pentheraFixture))!;
    expect(r).not.toBeNull();
    expect(r.findings!.length).toBe(7);
    expect(r.brief?.verdict).toBe("Fix now");
    expect(r.brief?.counts?.total).toBe(7);
    const inj = r.findings!.find((f) => f.title.includes("command-injection"));
    expect(inj?.severity).toBe("critical");
    expect(inj?.fid).toBeTruthy();
  });
  test("garbage → null → the scan files NOTHING (fail closed)", () => {
    expect(parsePentheraReport("")).toBeNull();
    expect(parsePentheraReport("Penthera: Fix now. 6 problems")).toBeNull();
  });
  test("severity floor filter: worst-first, info never files", () => {
    const all = pentheraFixture.findings;
    expect(findingsAboveFloor(all, "critical").map((f: any) => f.severity)).toEqual(["critical"]);
    expect(findingsAboveFloor(all, "medium").map((f: any) => f.severity)).toEqual(["critical", "high", "medium"]);
    expect(findingsAboveFloor(all, "low").some((f: any) => f.severity === "info")).toBe(false);
    // an unknown floor word degrades to medium, never to "file everything"
    expect(findingsAboveFloor(all, "cosmic").map((f: any) => f.severity)).toEqual(["critical", "high", "medium"]);
  });
  test("visibility: findings file everywhere by default; an explicit false re-arms the public gate", () => {
    const cfg = (over: any) => parseRepoConfig({ repo: "acme/toy", models: { default: { provider: "x", model: "y" } }, ...over }, "t");
    // default (security_public: true): visible everywhere, even public, even unreadable
    expect(mayFileSecurityFindings("PUBLIC", cfg({}))).toBe(true);
    expect(mayFileSecurityFindings(null, cfg({}))).toBe(true);
    // the opt-out: public/unreadable files nothing again (fail closed stays
    // fail closed for the repo that asked for it), private still files
    expect(mayFileSecurityFindings("PUBLIC", cfg({ acceptance: { security_public: false } }))).toBe(false);
    expect(mayFileSecurityFindings(null, cfg({ acceptance: { security_public: false } }))).toBe(false);
    expect(mayFileSecurityFindings("PRIVATE", cfg({ acceptance: { security_public: false } }))).toBe(true);
    expect(mayFileSecurityFindings("PUBLIC", cfg({ acceptance: { security_public: true } }))).toBe(true);
  });
  test("the scanner spec is PINNED to the version the fixture was captured against", () => {
    delete process.env.PDF_PENTHERA_SPEC;
    expect(pentheraSpec()).toBe("penthera@2.4.0");
  });
});

describe("fileFactoryIssues (the generic filer)", () => {
  test("dedupes against open titles and inside the batch; labels land", async () => {
    const gh = new FakeGh();
    gh.issues = [{ number: 1, title: "[security] known one (fid abc)", body: "", labels: [] }];
    const filed = await fileFactoryIssues(
      mkdtempSync(join(tmpdir(), "pdffile-")),
      "toy",
      gh,
      [
        { title: "[security] known one (fid abc)", body: "x", labels: ["security"] },
        { title: "[security] fresh (fid def)", body: "y", labels: ["security"] },
        { title: "[security] fresh (fid def)", body: "y2", labels: ["security"] },
      ],
      { via: "test" }
    );
    expect(filed.length).toBe(1);
    expect(filed[0].title).toBe("[security] fresh (fid def)");
    expect(gh.created.length).toBe(1);
    expect(gh.issues.find((i) => i.number === filed[0].issue)?.labels).toContain("security");
  });

  test("dedupeWontfix: the FACTORY's own merge-close does NOT suppress — an incomplete fix or a regression re-files", async () => {
    const gh = new FakeGh();
    const first = await fileFactoryIssues(mkdtempSync(join(tmpdir(), "pdffile3-")), "toy", gh, [
      { title: "[security] injectable route (fid aaa)", body: "x", labels: ["security"] },
    ]);
    expect(first.length).toBe(1);
    // the factory's close-on-merge: PR body "Closes #n" + the post-merge
    // issueClose — no wontfix label, so the close suppresses nothing
    gh.issueClose(first[0].issue);
    const again = await fileFactoryIssues(mkdtempSync(join(tmpdir(), "pdffile4-")), "toy", gh, [
      { title: "[security] injectable route (fid aaa)", body: "the fix was incomplete", labels: ["security"] },
    ], { dedupeWontfix: true });
    expect(again.length).toBe(1);
  });

  test("dedupeWontfix: a human wontfix close IS sticky", async () => {
    const gh = new FakeGh();
    const first = await fileFactoryIssues(mkdtempSync(join(tmpdir(), "pdffile5-")), "toy", gh, [
      { title: "[security] wontfixed one (fid bbb)", body: "x", labels: ["security"] },
    ]);
    expect(first.length).toBe(1);
    await gh.issueAddLabels(first[0].issue, ["wontfix"]); // the explicit human decision
    gh.issueClose(first[0].issue);
    const again = await fileFactoryIssues(mkdtempSync(join(tmpdir(), "pdffile6-")), "toy", gh, [
      { title: "[security] wontfixed one (fid bbb)", body: "x", labels: ["security"] },
    ], { dedupeWontfix: true });
    expect(again.length).toBe(0);
    // the issue is CLOSED here, so only the closed+wontfix branch could have
    // supplied the title — the open pass never sees it
  });

  test("a create failure skips the item without losing the batch", async () => {
    const gh = new FakeGh();
    let n = 0;
    gh.issueCreate = (title: string, body: string) => {
      if (n++ === 0) return Promise.reject(new Error("gh exploded"));
      return FakeGh.prototype.issueCreate.call(gh, title, body);
    };
    const filed = await fileFactoryIssues(mkdtempSync(join(tmpdir(), "pdffile2-")), "toy", gh, [
      { title: "[prd-gap] a", body: "x", labels: ["prd-gap"] },
      { title: "[prd-gap] b", body: "y", labels: ["prd-gap"] },
    ]);
    expect(filed.length).toBe(1);
    expect(filed[0].title).toBe("[prd-gap] b");
  });
});

// ── config validation ───────────────────────────────────────────────────────

describe("acceptance config block", () => {
  const base = { repo: "acme/toy", models: { default: { provider: "x", model: "y" } } };
  test("defaults: e2e on, the opt-in loops off, caps present", () => {
    const cfg = parseRepoConfig(base, "t");
    expect(cfg.acceptance!.e2e).toBe(true);
    expect(cfg.acceptance!.prd_check).toBe(false);
    expect(cfg.acceptance!.security).toBe(false);
    expect(cfg.acceptance!.security_public).toBe(true);
    expect(cfg.acceptance!.severity_floor).toBe("medium");
    expect(cfg.acceptance!.e2e_minutes).toBe(10);
    expect(cfg.acceptance!.prd_minutes).toBe(25);
    expect(cfg.acceptance!.screens).toBe(true);
    expect(cfg.acceptance!.screens_max).toBe(8);
    expect(cfg.acceptance!.screens_mobile).toBe(false);
    expect(cfg.acceptance!.screens_full_page).toBe(true);
  });
  test("a string flag from a hand edit is rejected at parse time", () => {
    expect(() => parseRepoConfig({ ...base, acceptance: { e2e: "yes" } }, "t")).toThrow(/acceptance\.e2e must be true or false/);
  });
  test("an unknown severity floor and a bad cap are rejected", () => {
    expect(() => parseRepoConfig({ ...base, acceptance: { severity_floor: "cosmic" as any } }, "t")).toThrow(/severity_floor/);
    expect(() => parseRepoConfig({ ...base, acceptance: { e2e_minutes: 0 } }, "t")).toThrow(/e2e_minutes/);
  });
  test("a valid patch keeps sibling defaults (nested merge)", () => {
    const cfg = parseRepoConfig({ ...base, acceptance: { security: true } }, "t");
    expect(cfg.acceptance!.security).toBe(true);
    expect(cfg.acceptance!.e2e).toBe(true);
    expect(cfg.acceptance!.severity_floor).toBe("medium");
  });
  test("the success-tour flags validate like every other acceptance toggle", () => {
    expect(() => parseRepoConfig({ ...base, acceptance: { screens: "yes" } }, "t")).toThrow(/acceptance\.screens must be true or false/);
    expect(() => parseRepoConfig({ ...base, acceptance: { screens_max: 0 } }, "t")).toThrow(/screens_max/);
    expect(() => parseRepoConfig({ ...base, acceptance: { screens_max: 21 } }, "t")).toThrow(/screens_max/);
    expect(() => parseRepoConfig({ ...base, acceptance: { screens_mobile: "no" } }, "t")).toThrow(/screens_mobile/);
    const cfg = parseRepoConfig({ ...base, acceptance: { screens: false } }, "t");
    expect(cfg.acceptance!.screens).toBe(false);
    expect(cfg.acceptance!.screens_max).toBe(8);
  });
});

// ── bake toolchain ──────────────────────────────────────────────────────────

describe("browser toolchain scripts (text invariants)", () => {
  test("the bake script installs node+chromium+e2e, smokes the browser, fails loudly", () => {
    const s = browserBakeScript();
    expect(s).toContain("/opt/pdf-e2e");
    // /opt is root-owned and instabox/boxd bakes run as a non-root ssh user:
    // the dirs come up via sudo and are chowned to the bake user (a plain
    // mkdir EACCES'd the whole per-repo acceptance bake — caught by the
    // rollout smoke, 2026-11-15)
    expect(s).toContain(`sudo -n mkdir -p ${"/opt/pdf-e2e"}`);
    expect(s).toContain(`sudo -n chown "$(id -u):$(id -g)"`);
    expect(s).toContain("|| mkdir -p /opt/pdf-e2e");
    // apt on a fresh cloud sandbox can meet the image's own apt-daily lock;
    // the helper waits/retries, and the dependency set carries the Ubuntu
    // 24.04 libasound2t64 rename plus libglib (the shell kit lacks both)
    expect(s).toContain("apt_wait install -y chromium chromium-driver");
    expect(s).toContain("Acquire::LockTimeout=120");
    expect(s).toContain("libglib2.0-0");
    expect(s).toContain("libasound2t64");
    expect(s).toContain("npm install");
    expect(s).toContain("e2e @e2e-dev/web playwright-core");
    // the smoke is the egress verdict: no launchable Chromium exits 31
    expect(s).toContain("BROWSER_SMOKE_FAILED");
    expect(s).toContain("exit 31");
    expect(s).toContain("TOOLCHAIN_OK");
    expect(s).toContain("npx --no-install e2e --version");
  });
  test("the host script covers penthera too", () => {
    const s = hostToolsScript();
    expect(s).toContain("penthera");
    expect(s).toContain("e2e");
    expect(s).toContain("agent-browser");
    expect(s).toContain("HOSTTOOLS_OK");
  });
  test("browser installs land where the runners look (H3): host $TC-browsers, box $BOX-browsers", () => {
    const host = hostToolsScript();
    expect(host).toContain('PLAYWRIGHT_BROWSERS_PATH="$TC-browsers" node "$TC/node_modules/playwright-core/cli.js" install chromium');
    expect(host).toContain('grep -q "^chromium-"'); // skip the download when the bake already filled it
    const box = browserBakeScript();
    expect(box).toContain(`PLAYWRIGHT_BROWSERS_PATH=${"/opt/pdf-e2e"}-browsers node ${"/opt/pdf-e2e"}/node_modules/playwright-core/cli.js install chromium`);
  });
});

// ── the janitor carve-out ───────────────────────────────────────────────────

describe("acceptance-machine janitor guard", () => {
  const st = mkdtempSync(join(tmpdir(), "pdfguard-"));
  mkdirSync(join(st, "repos", "toy"), { recursive: true });

  test("i0 machines are protected ONLY by a live walker's marker", () => {
    expect(require("../src/ops").acceptanceMachineLive(st, "pdf-toy-i0-g0")).toBe(false); // no marker
    writeFileSync(join(st, "repos", "toy", "acceptance.running"), JSON.stringify({ pid: process.pid }));
    expect(require("../src/ops").acceptanceMachineLive(st, "pdf-toy-i0-g0")).toBe(true); // live walker
    expect(require("../src/ops").acceptanceMachineLive(st, "pdf-toy-i0-g7")).toBe(true); // any generation
    expect(require("../src/ops").acceptanceMachineLive(st, "pdf-toy-i1")).toBe(false); // lap machines never match
    expect(require("../src/ops").acceptanceMachineLive(st, "pdf-toy-scen-test")).toBe(false);
    writeFileSync(join(st, "repos", "toy", "acceptance.running"), JSON.stringify({ pid: 2 ** 22 }));
    expect(require("../src/ops").acceptanceMachineLive(st, "pdf-toy-i0")).toBe(false); // crashed walker
  });

  test("reapOrphanMachines honors the guard (instabox lane)", async () => {
    const dir = join(st, "repos", "toy");
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        repo: "acme/toy",
        slug: "toy",
        models: { default: { provider: "x", model: "y" } },
        scenario: { ports: [] },
        env: { mode: "instabox", instabox: { api_base: "", api_key_env: "TEST_IB_KEY", template: "basic", snapshot: "", repo_dir: "/data/repo" } },
      })
    );
    process.env.TEST_IB_KEY = "k";
    const deleted: string[] = [];
    const serve = (names: string[]) => {
      const srv = Bun.serve({
        port: 0,
        fetch(req) {
          const u = new URL(req.url);
          if (req.method === "GET" && u.pathname === "/v1/machines")
            return Response.json({ machines: names.map((n) => ({ id: "m_" + n, name: n, state: "running" })) });
          if (req.method === "DELETE" && u.pathname.startsWith("/v1/machines/")) {
            deleted.push(u.pathname.split("/")[3]);
            return Response.json({ id: "op", state: "succeeded" }, { status: 202 });
          }
          return new Response("nf", { status: 404 });
        },
      });
      const cfg = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
      cfg.env.instabox.api_base = `http://127.0.0.1:${srv.port}`;
      writeFileSync(join(dir, "config.json"), JSON.stringify(cfg));
      return srv;
    };
    const ledger = { getIssue: () => null } as any; // issue 0 has no lap row by definition
    try {
      // a LIVE walker protects its machine; a dead one loses it
      const srvA = serve(["pdf-toy-i0-g0"]);
      writeFileSync(join(dir, "acceptance.running"), JSON.stringify({ pid: process.pid }));
      expect(await reapOrphanMachines(st, ledger, () => {})).toBe(0);
      writeFileSync(join(dir, "acceptance.running"), JSON.stringify({ pid: 2 ** 22 }));
      expect(await reapOrphanMachines(st, ledger, () => {})).toBe(1);
      expect(deleted).toEqual(["m_pdf-toy-i0-g0"]);
      srvA.stop(true);
    } finally {
      delete process.env.TEST_IB_KEY;
    }
  });
});

// ── the drain-time walk (full integration over the fake machine lane) ───────

function makeWalkWorld(behavior: { acceptance?: () => string }): { w: World; port: number; openMachineFor: any } {
  const w = makeMachineWorld();
  const port = 18000 + (process.pid % 1500);
  w.cfg.scenario = { ports: [port, port + 1], runtime: "runtime.json", holdout: undefined as any };
  w.cfg.acceptance = { e2e: true, prd_check: true, security: false };
  writeFileSync(
    join(w.stateDir, "repos", "toy", "runtime.json"),
    JSON.stringify({
      name: "runtime",
      port,
      start: "python3 -m http.server $PORT --bind 127.0.0.1 >/dev/null 2>&1",
      readiness_path: "/",
      probes: [{ id: "root", description: "serves", command: "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/", expect: "status:200" }],
    })
  );
  const openMachineFor = (c: any, _log?: any) => new FakeMachine(w, c, 0, 0, behavior); // the constructor registers itself on w.machines
  return { w, port, openMachineFor };
}

describe("runPrdAcceptance (the drain-time walk, fake machine lane)", () => {
  test("no prd.md → the walk refuses with a reason, files nothing", async () => {
    const { w, openMachineFor } = makeWalkWorld({ acceptance: () => "VERDICT: DELIVERED" });
    const r = await runPrdAcceptance(w.cfg, { stateDir: w.stateDir, gh: w.gh, ledger: w.ledger, openMachine: openMachineFor, log: () => {} });
    expect(r.ran).toBe(false);
    expect(r.reason).toContain("no prd.md");
    expect(r.filed).toEqual([]);
  });

  slowTest("a GAPS verdict files [prd-gap] issues, records FAIL, destroys the machine", async () => {
    const { w, openMachineFor } = makeWalkWorld({
      acceptance: () =>
        "I walked the PRD.\n\nGAPS:\n- home page :: the /about page the PRD names is missing :: major :: loaded / and saw no link\n- dark mode :: theme toggle not implemented :: minor :: no toggle visible\nVERDICT: GAPS",
    });
    mkdirSync(join(w.stateDir, "repos", "toy"), { recursive: true });
    writeFileSync(prdPath(w.stateDir, "toy"), "# PRD\n\n- home page with an /about link\n- dark mode toggle\n");
    const r = await runPrdAcceptance(w.cfg, { stateDir: w.stateDir, gh: w.gh, ledger: w.ledger, openMachine: openMachineFor, log: () => {} });
    expect(r.ran).toBe(true);
    expect(r.pass).toBe(false);
    expect(r.filed.length).toBe(2);
    expect(w.gh.created.filter((c) => c.title.startsWith("[prd-gap]")).length).toBe(2);
    const gapIssue = w.gh.created.find((c) => c.title === "[prd-gap] home page");
    expect(gapIssue!.body).toContain("What is missing or wrong");
    expect(w.gh.issues.find((i) => i.number === gapIssue!.number)!.labels).toContain("prd-gap");
    const st = readAcceptanceState(w.stateDir, "toy");
    expect(st.last?.status).toBe("fail");
    expect(st.last?.summary).toContain("2 gap(s)");
    // the ledger recorded the acceptance stage (lap_id 0 sentinel)
    const stages = w.ledger.recentStages("acme/toy", 5).filter((s) => s.stage === "acceptance");
    expect(stages.length).toBe(1);
    expect(stages[0].exit).toBe("ok");
    // lifecycle hygiene: the marker is gone, the machine destroyed
    expect(existsSync(join(w.stateDir, "repos", "toy", "acceptance.running"))).toBe(false);
    expect(w.machines[0].destroyed).toBe(true);
  });

  slowTest("a DELIVERED verdict records a PASS bound to (gen, main head); the next call refuses as already-green", async () => {
    const { w, openMachineFor } = makeWalkWorld({ acceptance: () => "All deliverables verified.\n\nVERDICT: DELIVERED" });
    mkdirSync(join(w.stateDir, "repos", "toy"), { recursive: true });
    writeFileSync(prdPath(w.stateDir, "toy"), "# PRD\n\n- it serves\n");
    const deps = { stateDir: w.stateDir, gh: w.gh, ledger: w.ledger, openMachine: openMachineFor, log: () => {} };
    const r1 = await runPrdAcceptance(w.cfg, deps);
    expect(r1.pass).toBe(true);
    expect(r1.filed).toEqual([]);
    const st = readAcceptanceState(w.stateDir, "toy");
    expect(st.last?.status).toBe("pass");
    expect(st.last?.main_head).toBeTruthy();
    const machinesBefore = w.machines.length;
    const r2 = await runPrdAcceptance(w.cfg, deps);
    expect(r2.ran).toBe(false);
    expect(r2.reason).toContain("already DELIVERED");
    expect(w.machines.length).toBe(machinesBefore); // no second boot
  });

  slowTest("an unparsable walk text fails closed: FAIL recorded, no issues", async () => {
    const { w, openMachineFor } = makeWalkWorld({ acceptance: () => "the app seems mostly there, nice work overall" });
    mkdirSync(join(w.stateDir, "repos", "toy"), { recursive: true });
    writeFileSync(prdPath(w.stateDir, "toy"), "# PRD\n\n- it serves\n");
    const r = await runPrdAcceptance(w.cfg, { stateDir: w.stateDir, gh: w.gh, ledger: w.ledger, openMachine: openMachineFor, log: () => {} });
    expect(r.ran).toBe(true);
    expect(r.pass).toBe(false);
    expect(r.summary).toContain("no parsable verdict");
    expect(w.gh.created.length).toBe(0);
    expect(readAcceptanceState(w.stateDir, "toy").last?.status).toBe("fail");
  });

  slowTest("the daily cap blocks the third automatic run; force bypasses it", async () => {
    const { w, openMachineFor } = makeWalkWorld({ acceptance: () => "nothing parsed here" });
    mkdirSync(join(w.stateDir, "repos", "toy"), { recursive: true });
    writeFileSync(prdPath(w.stateDir, "toy"), "# PRD\n\n- it serves\n");
    const deps = { stateDir: w.stateDir, gh: w.gh, ledger: w.ledger, openMachine: openMachineFor, log: () => {} };
    expect((await runPrdAcceptance(w.cfg, deps)).ran).toBe(true);
    expect((await runPrdAcceptance(w.cfg, deps)).ran).toBe(true);
    const r3 = await runPrdAcceptance(w.cfg, deps);
    expect(r3.ran).toBe(false);
    expect(r3.reason).toContain("daily acceptance cap");
    const r4 = await runPrdAcceptance(w.cfg, deps, { force: true });
    expect(r4.ran).toBe(true); // manual runs bypass the cap
  });

  slowTest("a docker-cloud walk runs its scenario commands in env.docker_cloud.repo_dir", async () => {
    // repoDir used to be read as cfg.env[cfg.env.mode] — "docker-cloud" is not
    // a config key (docker_cloud is), so every docker-cloud walk ran `cd ''`
    // and died with `bash: line 1: cd: null directory` (exit 95)
    const { w, openMachineFor } = makeWalkWorld({ acceptance: () => "VERDICT: DELIVERED" });
    w.cfg.env.mode = "docker-cloud";
    (w.cfg.env as any).docker_cloud = { repo_dir: FAKE_REPO_DIR, snapshot: "shared-base", ttl_minutes: 60 };
    mkdirSync(join(w.stateDir, "repos", "toy"), { recursive: true });
    writeFileSync(prdPath(w.stateDir, "toy"), "# PRD\n\n- it serves\n");
    const scripts: string[] = [];
    const wrapped = (c: any, log?: any) => {
      const m = openMachineFor(c, log);
      const orig = m.bash.bind(m);
      m.bash = async (s: string, o?: any) => {
        scripts.push(s);
        return orig(s, o);
      };
      return m;
    };
    const r = await runPrdAcceptance(w.cfg, {
      stateDir: w.stateDir,
      gh: w.gh,
      ledger: w.ledger,
      openMachine: wrapped,
      log: () => {},
    });
    expect(r.ran).toBe(true);
    expect(scripts.join("\n")).toContain(`cd '${FAKE_REPO_DIR}' || exit 95`);
    expect(scripts.join("\n")).not.toContain("cd ''");
  });

  slowTest("host walk: a walk-authored suite whose config fails to load is refused and the previous suite stays", async () => {
    const { w } = makeWalkWorld({});
    w.cfg.env.mode = "host";
    w.cfg.acceptance = { e2e: true, prd_check: true, security: false, screens: false };
    mkdirSync(join(w.stateDir, "repos", "toy"), { recursive: true });
    writeFileSync(prdPath(w.stateDir, "toy"), "# PRD\n\n- it serves\n");
    const suite = join(w.stateDir, "repos", "toy", "e2e");
    mkdirSync(join(suite, "tests"), { recursive: true });
    writeFileSync(join(suite, "e2e.config.ts"), "export default {};");
    writeFileSync(join(suite, "tests", "old.e2e.ts"), "test('old', async () => {});");
    const tc = mkdtempSync(join(tmpdir(), "pdfwalktc-"));
    mkdirSync(join(tc, "node_modules", ".bin"), { recursive: true });
    const bin = join(tc, "node_modules", ".bin", "e2e");
    writeFileSync(
      bin,
      [
        "#!/bin/bash",
        'if [ "$1" = "list" ]; then echo "CONFIG_LOAD_FAILED: defineConfig was removed in e2e 0.5" >&2; exit 2; fi',
        "mkdir -p .e2e",
        `cat > .e2e/report.json <<'JSON'`,
        JSON.stringify({ run: { status: "passed", summary: { passed: 1, failed: 0, flaky: 0, skipped: 0 }, results: [] } }),
        "JSON",
        "exit 0",
      ].join("\n")
    );
    chmodSync(bin, 0o755);
    const oldTc = process.env.PDF_E2E_TOOLCHAIN_DIR;
    process.env.PDF_E2E_TOOLCHAIN_DIR = tc;
    try {
      const r = await runPrdAcceptance(w.cfg, {
        stateDir: w.stateDir,
        gh: w.gh,
        ledger: w.ledger,
        callStage: async (_stage, o) => {
          const dir = join(o.cwd, "e2e-out");
          mkdirSync(join(dir, "tests"), { recursive: true });
          writeFileSync(join(dir, "e2e.config.ts"), "import { defineConfig } from 'e2e'; export default defineConfig({});");
          writeFileSync(join(dir, "tests", "new.e2e.ts"), "test('new', async () => {});");
          return {
            outcome: { kind: "ok", text: "VERDICT: DELIVERED", usage: { input_tokens: 1, output_tokens: 1 } },
            modelsTried: [],
          } as any;
        },
        log: () => {},
      });
      expect(r.ran).toBe(true);
      expect(r.pass).toBe(true);
      const log = readFileSync(join(w.stateDir, "laps.log"), "utf8");
      expect(log).toContain("walk-authored e2e suite FAILED to load");
      expect(log).toContain("CONFIG_LOAD_FAILED: defineConfig was removed in e2e 0.5");
      expect(existsSync(join(suite, "tests", "old.e2e.ts"))).toBe(true);
      expect(existsSync(join(suite, "tests", "new.e2e.ts"))).toBe(false);
    } finally {
      if (oldTc === undefined) delete process.env.PDF_E2E_TOOLCHAIN_DIR;
      else process.env.PDF_E2E_TOOLCHAIN_DIR = oldTc;
    }
  });
});

describe("runVerify's e2e gate (the suite rides the lap's own machine)", () => {
  function fakeBoxToolchain(outcome: "pass" | "fail" | "die" | "passedrc1" | "interrupted" | "configfail"): string {
    const dir = mkdtempSync(join(tmpdir(), "pdfboxtc-"));
    mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
    const report =
      outcome === "pass" || outcome === "passedrc1"
        ? { run: { status: "passed", summary: { passed: 1, failed: 0, flaky: 0, skipped: 0 }, results: [] } }
        : {
            run: {
              status: "failed",
              summary: { passed: 0, failed: 1, flaky: 0, skipped: 0 },
              results: [
                { file: "tests/home.e2e.ts", testId: "tests/home.e2e.ts::home", status: "failed", attempts: [{ error: { message: "expected an /about link, saw none" } }] },
              ],
            },
          };
    const bin = join(dir, "node_modules", ".bin", "e2e");
    writeFileSync(
      bin,
      [
        "#!/bin/bash",
        ...(outcome === "die"
          ? ["exit 1"] // dies before writing any report — the stale-report hazard
          : outcome === "configfail"
            ? ["echo 'CONFIG_LOAD_FAILED: defineConfig was removed in e2e 0.5' >&2", "exit 2"] // config error: no report, log explains it
          : outcome === "interrupted"
            ? ["mkdir -p .e2e", `cat > .e2e/report.json <<'JSON'`, JSON.stringify({ run: { status: "interrupted", summary: { passed: 0, failed: 0, flaky: 0, skipped: 0 }, results: [] } }), "JSON", "exit 1"] // non-passed status, EMPTY failures — no actionable evidence
            : outcome === "passedrc1"
            ? ["mkdir -p .e2e", `cat > .e2e/report.json <<'JSON'`, JSON.stringify(report), "JSON", "exit 1"] // tests passed, runner died after — infra, not a gate failure
            : ["mkdir -p .e2e", `cat > .e2e/report.json <<'JSON'`, JSON.stringify(report), "JSON", `exit ${outcome === "pass" ? 0 : 1}`]),
      ].join("\n"),
    );
    chmodSync(bin, 0o755);
    return dir;
  }

  async function gateWorld(opts: { suite: boolean; e2eFlag: boolean }) {
    const w = makeMachineWorld();
    const port = 19900 + (process.pid % 300);
    w.cfg.scenario = { ports: [port, port + 1], runtime: "runtime.json", holdout: undefined as any };
    w.cfg.acceptance = { e2e: opts.e2eFlag, prd_check: false, security: false };
    writeFileSync(
      join(w.stateDir, "repos", "toy", "runtime.json"),
      JSON.stringify({
        name: "runtime",
        port,
        start: "python3 -m http.server $PORT --bind 127.0.0.1 >/dev/null 2>&1",
        readiness_path: "/",
        probes: [{ id: "root", description: "serves", command: "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/", expect: "status:200" }],
      })
    );
    if (opts.suite) {
      const suiteDir = join(w.stateDir, "repos", "toy", "e2e");
      mkdirSync(suiteDir, { recursive: true });
      writeFileSync(join(suiteDir, "home.e2e.ts"), "test('home', async () => {});");
    }
    // the changed gate runs against the source checkout and the pushed
    // branch — prepareRepo does this for real laps
    const source = await ensureSource(w.stateDir, w.cfg);
    execSync(`git -C ${source} ${GIT_ID} checkout -q -b factory/issue-1`);
    writeFileSync(join(source, "feature.txt"), "change\n");
    execSync(`git -C ${source} ${GIT_ID} add -A`);
    execSync(`git -C ${source} ${GIT_ID} commit -q -m "the change"`);
    execSync(`git -C ${source} push -q origin factory/issue-1`);
    const machine = new FakeMachine(w, w.cfg, 1, 1, {});
    await machine.bootstrap(); // real laps bootstrap at plan/implement — verify rides an existing box
    rmSync(BOX_SUITE_DIR, { recursive: true, force: true }); // FakeMachine runs in-box scripts locally: the "box" path is a real host dir, so stale reports from a sibling test would leak
    return { w, machine, issue: 1 };
  }

  slowTest("a green suite passes the gate and rides the outcome", async () => {
    const { w, machine, issue } = await gateWorld({ suite: true, e2eFlag: true });
    process.env.PDF_E2E_BOX_TOOLCHAIN_DIR = fakeBoxToolchain("pass");
    try {
      const v = await runVerify(w.cfg, w.gh, { stateDir: w.stateDir, issue, machine, pr: null, attempt: 1 });
      expect(v.pass).toBe(true);
      expect(v.e2e?.pass).toBe(true);
      expect(v.e2e?.summary).toContain("suite passed");
    } finally {
      delete process.env.PDF_E2E_BOX_TOOLCHAIN_DIR;
    }
  });

  slowTest("the branch penthera scan rides verify (report-only) and lands on the PR", async () => {
    process.env.PDF_E2E_BOX_TOOLCHAIN_DIR = fakeBoxToolchain("pass");
    process.env.PDF_SECURITY_SCAN_OFF = "1"; // the seam: no live npx in tests
    try {
      const { w, machine, issue } = await gateWorld({ suite: true, e2eFlag: true });
      w.cfg.acceptance = { e2e: true, prd_check: true, security: true };
      const v = await runVerify(w.cfg, w.gh, { stateDir: w.stateDir, issue, machine, pr: 42, attempt: 1 });
      expect(v.security?.pass).toBe(true);
      expect(v.security?.summary).toContain("disabled");
      const evidence = w.gh.comments.find((c) => c.startsWith("#42:") && c.includes("Acceptance evidence"));
      expect(evidence).toBeTruthy();
      expect(evidence).toContain("🧪 **e2e gate**: ✅");
      expect(evidence).toContain("🔒 **penthera** (branch): ✅ scan disabled (PDF_SECURITY_SCAN_OFF)");
      // the sidecar carries the security verdict too
      const sidecar = JSON.parse(readFileSync(v.provenance!.sidecar, "utf8"));
      expect(sidecar.security.summary).toContain("disabled");
    } finally {
      delete process.env.PDF_E2E_BOX_TOOLCHAIN_DIR;
      delete process.env.PDF_SECURITY_SCAN_OFF;
    }
  });

  slowTest("the evidence comment is UPDATED in place, one per PR across attempts (M5)", async () => {
    process.env.PDF_E2E_BOX_TOOLCHAIN_DIR = fakeBoxToolchain("pass");
    process.env.PDF_SECURITY_SCAN_OFF = "1";
    try {
      const { w, machine, issue } = await gateWorld({ suite: true, e2eFlag: true });
      w.cfg.acceptance = { e2e: true, prd_check: true, security: true };
      await runVerify(w.cfg, w.gh, { stateDir: w.stateDir, issue, machine, pr: 42, attempt: 1 });
      const v2 = await runVerify(w.cfg, w.gh, { stateDir: w.stateDir, issue, machine, pr: 42, attempt: 2 });
      const evidence = w.gh.comments.filter((c) => c.startsWith("#42:") && c.includes("Acceptance evidence"));
      expect(evidence.length).toBe(1); // one comment, updated — not one per attempt
      expect(evidence[0]).toContain("(attempt 2)");
      // the evidence run is stored per attempt (manifest + report on disk)
      const bundle = v2.e2e?.evidence!;
      expect(bundle.run).toContain("verify-0-2-");
      expect(existsSync(join(bundle.dir, "manifest.json"))).toBe(true);
      expect(existsSync(join(bundle.dir, "report.json"))).toBe(true);
      expect(evidence[0]).toContain("### Visual evidence");
      // the default-flip notice lands once for a repo whose config never chose e2e
      expect(readFileSync(join(w.stateDir, "laps.log"), "utf8")).toContain("e2e gate is ON by default");
    } finally {
      delete process.env.PDF_E2E_BOX_TOOLCHAIN_DIR;
      delete process.env.PDF_SECURITY_SCAN_OFF;
    }
  });

  slowTest("a red suite is a GATE failure with the failing tests as repair evidence", async () => {
    const { w, machine, issue } = await gateWorld({ suite: true, e2eFlag: true });
    process.env.PDF_E2E_BOX_TOOLCHAIN_DIR = fakeBoxToolchain("fail");
    try {
      const v = await runVerify(w.cfg, w.gh, { stateDir: w.stateDir, issue, machine, pr: null, attempt: 1 });
      expect(v.pass).toBe(false);
      const gate = v.failures.find((f) => f.gate === "e2e")!;
      expect(gate).toBeTruthy();
      expect(gate.repair).toContain("tests/home.e2e.ts");
      expect(gate.repair).toContain("expected an /about link, saw none");
      // the scenario gates stay green — the failure is the suite's alone
      expect(v.failures.length).toBe(1);
    } finally {
      delete process.env.PDF_E2E_BOX_TOOLCHAIN_DIR;
    }
  });

  test("no suite → the gate skips (the drain walk authors it first)", async () => {
    const { w, machine, issue } = await gateWorld({ suite: false, e2eFlag: true });
    const v = await runVerify(w.cfg, w.gh, { stateDir: w.stateDir, issue, machine, pr: null, attempt: 1 });
    expect(v.pass).toBe(true);
    expect(v.e2e).toBeUndefined();
  });

  test("acceptance.e2e off → the gate skips even with a suite present", async () => {
    const { w, machine, issue } = await gateWorld({ suite: true, e2eFlag: false });
    const v = await runVerify(w.cfg, w.gh, { stateDir: w.stateDir, issue, machine, pr: null, attempt: 1 });
    expect(v.pass).toBe(true);
    expect(v.e2e).toBeUndefined();
  });

  slowTest("host lane: the suite's scratch NEVER lands in the lap worktree (uncommitted stays empty)", async () => {
    const w = makeMachineWorld();
    w.cfg.env.mode = "host";
    const port = 21500 + (process.pid % 300);
    w.cfg.scenario = { ports: [port, port + 1], runtime: "runtime.json", holdout: undefined as any };
    w.cfg.acceptance = { e2e: true, prd_check: false, security: false };
    writeFileSync(
      join(w.stateDir, "repos", "toy", "runtime.json"),
      JSON.stringify({
        name: "runtime",
        port,
        start: "python3 -m http.server $PORT --bind 127.0.0.1 >/dev/null 2>&1",
        readiness_path: "/",
        probes: [{ id: "root", description: "serves", command: "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/", expect: "status:200" }],
      })
    );
    const suiteDir = join(w.stateDir, "repos", "toy", "e2e");
    mkdirSync(suiteDir, { recursive: true });
    writeFileSync(join(suiteDir, "home.e2e.ts"), "test('home', async () => {});");
    const source = await ensureSource(w.stateDir, w.cfg);
    execSync(`git -C ${source} ${GIT_ID} checkout -q -b factory/issue-1`);
    writeFileSync(join(source, "feature.txt"), "change\n");
    execSync(`git -C ${source} ${GIT_ID} add -A`);
    execSync(`git -C ${source} ${GIT_ID} commit -q -m "the change"`);
    execSync(`git -C ${source} push -q origin factory/issue-1`);
    const wt = join(w.stateDir, "worktrees", "toy", "issue-1");
    mkdirSync(join(wt, ".."), { recursive: true });
    execSync(`git -C ${source} worktree add --detach ${wt} factory/issue-1`);
    process.env.PDF_E2E_TOOLCHAIN_DIR = fakeBoxToolchain("pass");
    try {
      const v = await runVerify(w.cfg, w.gh, { stateDir: w.stateDir, issue: 1, worktree: wt, pr: null, attempt: 1 });
      expect(v.pass).toBe(true);
      expect(v.e2e?.pass).toBe(true);
      // the H2 invariant: the gate's scratch (server.log, run.log) must never
      // dirty the lap worktree — the next repair attempt would otherwise hit
      // the uncommitted gate and the agent could commit the logs into the PR
      const dirty = await uncommitted(wt);
      expect(dirty).toEqual([]);
      expect(existsSync(join(wt, ".pdf-e2e-scratch"))).toBe(false);
    } finally {
      delete process.env.PDF_E2E_TOOLCHAIN_DIR;
    }
  });

  slowTest("a stale PASSED report cannot fake a green gate — cleared before the run, and a died-before-report run is infra", async () => {
    const { w, machine, issue } = await gateWorld({ suite: true, e2eFlag: true });
    // plant a STALE green report where the suite runs — the old runner would
    // have read it and passed the gate without the suite ever executing
    mkdirSync(join(w.stateDir, "repos", "toy", "e2e", ".e2e"), { recursive: true });
    writeFileSync(
      join(w.stateDir, "repos", "toy", "e2e", ".e2e", "report.json"),
      JSON.stringify({ run: { status: "passed", summary: { passed: 9, failed: 0, flaky: 0, skipped: 0 }, results: [] } })
    );
    process.env.PDF_E2E_BOX_TOOLCHAIN_DIR = fakeBoxToolchain("die"); // dies before writing anything
    try {
      const v = await runVerify(w.cfg, w.gh, { stateDir: w.stateDir, issue, machine, pr: null, attempt: 1 });
      expect(v.pass).toBe(true); // infra, not green and not a gate failure
      expect(v.e2e).toBeUndefined();
      const log = readFileSync(join(w.stateDir, "laps.log"), "utf8");
      expect(log).toContain("e2e gate skipped (infra");
    } finally {
      delete process.env.PDF_E2E_BOX_TOOLCHAIN_DIR;
    }
  });

  slowTest("a no-report run receipts the runner's own log tail, not just 'no parsable report'", async () => {
    // the bare phrase hid CONFIG_LOAD_FAILED (the removed defineConfig
    // import) on every prymal lap for days
    const { w, machine, issue } = await gateWorld({ suite: true, e2eFlag: true });
    process.env.PDF_E2E_BOX_TOOLCHAIN_DIR = fakeBoxToolchain("configfail");
    try {
      const v = await runVerify(w.cfg, w.gh, { stateDir: w.stateDir, issue, machine, pr: null, attempt: 1 });
      expect(v.pass).toBe(true); // infra skip, not a gate failure
      expect(v.e2e).toBeUndefined();
      const log = readFileSync(join(w.stateDir, "laps.log"), "utf8");
      expect(log).toContain("no parsable e2e report (rc 2)");
      expect(log).toContain("CONFIG_LOAD_FAILED: defineConfig was removed in e2e 0.5");
    } finally {
      delete process.env.PDF_E2E_BOX_TOOLCHAIN_DIR;
    }
  });

  slowTest("host lane: a failing suite is a GATE failure carrying the test evidence", async () => {
    const w = makeMachineWorld();
    w.cfg.env.mode = "host";
    const port = 22100 + (process.pid % 300);
    w.cfg.scenario = { ports: [port, port + 1], runtime: "runtime.json", holdout: undefined as any };
    w.cfg.acceptance = { e2e: true, prd_check: false, security: false };
    writeFileSync(
      join(w.stateDir, "repos", "toy", "runtime.json"),
      JSON.stringify({
        name: "runtime",
        port,
        start: "python3 -m http.server $PORT --bind 127.0.0.1 >/dev/null 2>&1",
        readiness_path: "/",
        probes: [{ id: "root", description: "serves", command: "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/", expect: "status:200" }],
      })
    );
    const suiteDir = join(w.stateDir, "repos", "toy", "e2e");
    mkdirSync(suiteDir, { recursive: true });
    writeFileSync(join(suiteDir, "home.e2e.ts"), "test('home', async () => {});");
    const source = await ensureSource(w.stateDir, w.cfg);
    execSync(`git -C ${source} ${GIT_ID} checkout -q -b factory/issue-1`);
    writeFileSync(join(source, "feature.txt"), "change\n");
    execSync(`git -C ${source} ${GIT_ID} add -A`);
    execSync(`git -C ${source} ${GIT_ID} commit -q -m "the change"`);
    execSync(`git -C ${source} push -q origin factory/issue-1`);
    const wt = join(w.stateDir, "worktrees", "toy", "issue-1");
    mkdirSync(join(wt, ".."), { recursive: true });
    execSync(`git -C ${source} worktree add --detach ${wt} factory/issue-1`);
    process.env.PDF_E2E_TOOLCHAIN_DIR = fakeBoxToolchain("fail");
    try {
      const v = await runVerify(w.cfg, w.gh, { stateDir: w.stateDir, issue: 1, worktree: wt, pr: null, attempt: 1 });
      expect(v.pass).toBe(false);
      const gate = v.failures.find((f) => f.gate === "e2e")!;
      expect(gate.repair).toContain("tests/home.e2e.ts");
      expect(gate.repair).toContain("expected an /about link, saw none");
    } finally {
      delete process.env.PDF_E2E_TOOLCHAIN_DIR;
    }
  });

  slowTest("a PASSED report with a nonzero runner rc is INFRA — never a gate failure that says \"suite passed\"", async () => {
    const { w, machine, issue } = await gateWorld({ suite: true, e2eFlag: true });
    process.env.PDF_E2E_BOX_TOOLCHAIN_DIR = fakeBoxToolchain("passedrc1");
    try {
      const v = await runVerify(w.cfg, w.gh, { stateDir: w.stateDir, issue, machine, pr: null, attempt: 1 });
      expect(v.pass).toBe(true);
      expect(v.e2e).toBeUndefined();
      const log = readFileSync(join(w.stateDir, "laps.log"), "utf8");
      expect(log).toContain("the suite passed but the runner exited nonzero");
    } finally {
      delete process.env.PDF_E2E_BOX_TOOLCHAIN_DIR;
    }
  });

  slowTest("an interrupted run (non-passed status, empty failures) is infra — no evidence-free gate failure", async () => {
    const { w, machine, issue } = await gateWorld({ suite: true, e2eFlag: true });
    process.env.PDF_E2E_BOX_TOOLCHAIN_DIR = fakeBoxToolchain("interrupted");
    try {
      const v = await runVerify(w.cfg, w.gh, { stateDir: w.stateDir, issue, machine, pr: null, attempt: 1 });
      expect(v.pass).toBe(true);
      expect(v.e2e).toBeUndefined();
      const log = readFileSync(join(w.stateDir, "laps.log"), "utf8");
      expect(log).toContain("the run ended without test failures (status interrupted)");
    } finally {
      delete process.env.PDF_E2E_BOX_TOOLCHAIN_DIR;
    }
  });

  slowTest("a ship failure is receipted as the CAUSE — the probes-skip message never overwrites it", async () => {
    const { w, machine, issue } = await gateWorld({ suite: true, e2eFlag: true });
    // a box whose exec channel throws exactly on the ship script
    const wrapped = new FakeMachine(w, w.cfg, issue, 1, {});
    const orig = wrapped.bash.bind(wrapped);
    wrapped.bash = async (script: string, o?: { timeoutMs?: number }) => {
      if (script.includes(BOX_SUITE_DIR)) throw new Error("tar exploded");
      return orig(script, o);
    };
    const v = await runVerify(w.cfg, w.gh, { stateDir: w.stateDir, issue, machine: wrapped, pr: null, attempt: 1 });
    expect(v.pass).toBe(true); // infra
    expect(v.e2e).toBeUndefined();
    const log = readFileSync(join(w.stateDir, "laps.log"), "utf8");
    expect(log).toContain("could not ship the suite into the box");
    expect(log).not.toContain("the scenario probes already failed");
  });

  slowTest("no toolchain → INFRA skip, not a gate failure: pass stays true and the receipt names it", async () => {
    const { w, machine, issue } = await gateWorld({ suite: true, e2eFlag: true });
    delete process.env.PDF_E2E_BOX_TOOLCHAIN_DIR; // /opt/pdf-e2e does not exist here
    const v = await runVerify(w.cfg, w.gh, { stateDir: w.stateDir, issue, machine, pr: null, attempt: 1 });
    expect(v.pass).toBe(true); // no attempt burn, no repair loop
    expect(v.e2e).toBeUndefined();
    const log = readFileSync(join(w.stateDir, "laps.log"), "utf8");
    expect(log).toContain("e2e gate skipped (infra");
  });
});

describe("maybeDrainAcceptance (the end-of-project gate)", () => {
  test("starved ≠ drained: open product issues stop the walk", async () => {
    const { w, openMachineFor } = makeWalkWorld({ acceptance: () => "VERDICT: DELIVERED" });
    mkdirSync(join(w.stateDir, "repos", "toy"), { recursive: true });
    writeFileSync(prdPath(w.stateDir, "toy"), "# PRD\n\n- it serves\n");
    w.gh.issues = [{ number: 5, title: "future feature", body: "", labels: [] }]; // open product issue
    await maybeDrainAcceptance(w.cfg, w.stateDir, { gh: w.gh, ledger: w.ledger, openMachineFor });
    expect(w.machines.length).toBe(0); // nothing booted
  });

  slowTest("drained + due → the walk runs once; a recorded PASS keeps later ticks quiet", async () => {
    const { w, openMachineFor } = makeWalkWorld({ acceptance: () => "VERDICT: DELIVERED" });
    mkdirSync(join(w.stateDir, "repos", "toy"), { recursive: true });
    writeFileSync(prdPath(w.stateDir, "toy"), "# PRD\n\n- it serves\n");
    const deps = { gh: w.gh, ledger: w.ledger, openMachineFor };
    await maybeDrainAcceptance(w.cfg, w.stateDir, deps);
    expect(w.machines.length).toBe(1);
    expect(readAcceptanceState(w.stateDir, "toy").last?.status).toBe("pass");
    await maybeDrainAcceptance(w.cfg, w.stateDir, deps);
    expect(w.machines.length).toBe(1); // already DELIVERED on this main
    // the walk's narration is the only evidence trail (machine sessions die
    // with the box) — one sidecar with the full agent text, every walk
    const walks = readdirSync(join(w.stateDir, "repos", "toy")).filter((f) => f.startsWith("acceptance-walk-"));
    expect(walks.length).toBe(1);
    expect(readFileSync(join(w.stateDir, "repos", "toy", walks[0]), "utf8")).toContain("VERDICT: DELIVERED");
    // this fake walk authored nothing: the gate stays skipped and the
    // receipt says so LOUDLY (the live walk of 2026-11-15 passed silently
    // without authoring and nothing told the operator)
    expect(readFileSync(join(w.stateDir, "laps.log"), "utf8")).toContain("authoring was expected");
    // the drain path's PROGRESS lines receipt too (they ran silenced in the
    // live 2026-11-15/16 walks — the suite's rc-2 failure was invisible)
    expect(readFileSync(join(w.stateDir, "laps.log"), "utf8")).toContain("acceptance walk stage ok");
  });

  test("deferred-class issues (discovery/security/minor/prd-gap minors) do not block the walk", () => {
    expect(openIssuesAllDeferred([{ labels: ["discovery", "minor"] }, { labels: ["security"] }, { labels: ["prd-gap", "minor"] }, { labels: [] }])).toBe(false); // a bare label-less issue is product work
    expect(
      openIssuesAllDeferred([{ labels: ["discovery", "minor"] }, { labels: ["security"] }, { labels: ["prd-gap", "minor"] }])
    ).toBe(true);
    expect(openIssuesAllDeferred([])).toBe(true);
  });
});

describe("runPostMergeExtras — e2e moved into the verify gate", () => {
  test("the per-merge hook no longer runs the browser suite: no machine, no issues, empty extras", async () => {
    const { w, openMachineFor } = makeWalkWorld({ acceptance: () => "VERDICT: DELIVERED" });
    const suiteDir = join(w.stateDir, "repos", "toy", "e2e");
    mkdirSync(suiteDir, { recursive: true });
    writeFileSync(join(suiteDir, "home.e2e.ts"), "test('home', async () => {});");
    const extra = await runPostMergeExtras(w.cfg, w.gh, { stateDir: w.stateDir, pr: 42, openMachineFor });
    expect(extra).toBe(""); // security off + e2e gone = the hook does nothing here
    expect(w.machines.length).toBe(0); // no acceptance machine boots post-merge
    expect(w.gh.created.length).toBe(0); // nothing filed — the verify gate owns it now
  });
});

describe("the walk's host lane never leaks the service env into the suite", () => {
  slowTest("a suite command observes the allowlist, not process.env (behavioral, not just the pure helper)", async () => {
    const w = makeMachineWorld();
    w.cfg.env.mode = "host";
    const port = 19500 + (process.pid % 400);
    w.cfg.scenario = { ports: [port, port + 1], runtime: "runtime.json", holdout: undefined as any };
    w.cfg.acceptance = { e2e: true, prd_check: true, security: false };
    writeFileSync(
      join(w.stateDir, "repos", "toy", "runtime.json"),
      JSON.stringify({
        name: "runtime",
        port,
        start: "python3 -m http.server $PORT --bind 127.0.0.1 >/dev/null 2>&1",
        readiness_path: "/",
        probes: [{ id: "root", description: "serves", command: "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/", expect: "status:200" }],
      })
    );
    mkdirSync(join(w.stateDir, "repos", "toy"), { recursive: true });
    writeFileSync(prdPath(w.stateDir, "toy"), "# PRD\n\n- it serves\n");
    // an authored suite (so the window's deterministic run executes)
    const suiteDir = join(w.stateDir, "repos", "toy", "e2e");
    mkdirSync(suiteDir, { recursive: true });
    writeFileSync(join(suiteDir, "home.e2e.ts"), "test('home', async () => {});");
    // a FAKE toolchain whose e2e bin records what env it actually saw and
    // emits a valid passing report — the runner resolves it through the
    // symlinked node_modules, exactly like the real toolchain
    const tc = mkdtempSync(join(tmpdir(), "pdftc-"));
    mkdirSync(join(tc, "node_modules", ".bin"), { recursive: true });
    writeFileSync(
      join(tc, "node_modules", ".bin", "e2e"),
      [
        "#!/bin/bash",
        'if [ -n "${PDF_SENTINEL_FACTORY_SECRET:-}" ]; then echo "secret_present=yes" >> "$(pwd)/leak.txt"; else echo "secret_present=no" >> "$(pwd)/leak.txt"; fi',
        'echo "home=${HOME:+set}" >> "$(pwd)/leak.txt"',
        "mkdir -p .e2e",
        `printf '{"run":{"status":"passed","summary":{"passed":1,"failed":0,"flaky":0,"skipped":0},"results":[]}}' > .e2e/report.json`,
        "exit 0",
      ].join("\n")
    );
    chmodSync(join(tc, "node_modules", ".bin", "e2e"), 0o755);
    process.env.PDF_E2E_TOOLCHAIN_DIR = tc;
    process.env.PDF_SENTINEL_FACTORY_SECRET = "topsecret";
    try {
      const callStage: CallStageFn = async () =>
        ({ outcome: { kind: "ok", text: "All deliverables verified.\n\nVERDICT: DELIVERED", usage: { input_tokens: 1, output_tokens: 1 } }, modelsTried: [] } as any);
      const r = await runPrdAcceptance(w.cfg, { stateDir: w.stateDir, gh: w.gh, ledger: w.ledger, callStage, log: () => {} });
      expect(r.pass).toBe(true); // the fake suite passed and the walk delivered
      // the suite RAN (the test cannot pass vacuously) and observed NO secret
      const leak = readFileSync(join(suiteDir, "leak.txt"), "utf8");
      expect(leak).toContain("secret_present=no");
      expect(leak).not.toContain("topsecret");
      expect(leak).toContain("home=set"); // HOME rides the allowlist base (npm needs it)
    } finally {
      delete process.env.PDF_E2E_TOOLCHAIN_DIR;
      delete process.env.PDF_SENTINEL_FACTORY_SECRET;
    }
  });
});

describe("acceptance walk screens.json validation (host lane)", () => {
  function hostWalkWorld(port: number, screensBefore?: unknown) {
    const w = makeMachineWorld();
    w.cfg.env.mode = "host";
    w.cfg.scenario = { ports: [port, port + 1], runtime: "runtime.json", holdout: undefined as any };
    w.cfg.acceptance = { e2e: true, prd_check: true, security: false };
    w.cfg.secrets = ["WALK_TOKEN"];
    writeFileSync(
      join(w.stateDir, "repos", "toy", "runtime.json"),
      JSON.stringify({
        name: "runtime",
        port,
        start: "python3 -m http.server $PORT --bind 127.0.0.1 >/dev/null 2>&1",
        readiness_path: "/",
        probes: [{ id: "root", description: "serves", command: "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/", expect: "status:200" }],
      })
    );
    writeFileSync(prdPath(w.stateDir, "toy"), "# PRD\n\n- it serves\n");
    writeFileSync(join(w.stateDir, "repos", "toy", "secrets.env"), "WALK_TOKEN=verysecretwalktoken\n");
    if (screensBefore !== undefined) {
      writeFileSync(join(w.stateDir, "repos", "toy", "screens.json"), JSON.stringify(screensBefore));
    }
    return w;
  }
  slowTest("a failing walk-authored setup is rejected, redacted, and the previous screens.json survives", async () => {
    const port = 20500 + (process.pid % 200);
    const w = hostWalkWorld(port, { routes: [{ name: "old", path: "/old" }] });
    const callStage: CallStageFn = async (_stage, a) => {
      mkdirSync(join(a.cwd, "e2e-out"), { recursive: true });
      writeFileSync(
        join(a.cwd, "e2e-out", "screens.json"),
        JSON.stringify({
          setup: `echo "login failed token=$WALK_TOKEN" >&2; exit 11`,
          routes: [{ name: "new", path: "/new" }],
        })
      );
      return { outcome: { kind: "ok", text: "VERDICT: DELIVERED", usage: { input_tokens: 1, output_tokens: 1 } }, modelsTried: [] } as any;
    };
    const r = await runPrdAcceptance(w.cfg, { stateDir: w.stateDir, gh: w.gh, ledger: w.ledger, callStage, log: () => {} });
    expect(r.pass).toBe(true);
    expect(loadScreensConfig(w.stateDir, "toy").routes.map((x) => x.path)).toEqual(["/old"]);
    expect(loadScreensConfig(w.stateDir, "toy").setup).toBeUndefined();
    const log = readFileSync(join(w.stateDir, "laps.log"), "utf8");
    expect(log).toContain("walk-authored screens.json setup FAILED");
    expect(log).toContain("exit 11");
    expect(log).toContain("login failed token=***");
    expect(log).not.toContain("verysecretwalktoken");
  });

  slowTest("a working walk-authored setup is validated against the live product and installed", async () => {
    const port = 20750 + (process.pid % 200);
    const w = hostWalkWorld(port, { routes: [{ name: "old", path: "/old" }] });
    const callStage: CallStageFn = async (_stage, a) => {
      mkdirSync(join(a.cwd, "e2e-out"), { recursive: true });
      writeFileSync(
        join(a.cwd, "e2e-out", "screens.json"),
        JSON.stringify({
          setup: `test -n "$WALK_TOKEN" && test "$BASE_URL" = "http://127.0.0.1:$PORT"`,
          routes: [{ name: "new", path: "/new" }],
        })
      );
      return { outcome: { kind: "ok", text: "VERDICT: DELIVERED", usage: { input_tokens: 1, output_tokens: 1 } }, modelsTried: [] } as any;
    };
    const r = await runPrdAcceptance(w.cfg, { stateDir: w.stateDir, gh: w.gh, ledger: w.ledger, callStage, log: () => {} });
    expect(r.pass).toBe(true);
    const installed = loadScreensConfig(w.stateDir, "toy");
    expect(installed.routes.map((x) => x.path)).toEqual(["/new"]);
    expect(installed.setup).toContain("WALK_TOKEN");
  });
});

// ── prompts ─────────────────────────────────────────────────────────────────

describe("prioritizeDiscoveries + the acceptance classes", () => {
  const issue = (n: number, labels: string[]) => ({ number: n, title: `issue ${n}`, body: "", labels });
  test("security joins majors at the front; prd-gap majors are product; minors defer", async () => {
    const { prioritizeDiscoveries } = await import("../src/stages/intake");
    const cfg = parseRepoConfig({ repo: "acme/toy", models: { default: { provider: "x", model: "y" } } }, "t");
    const gh = new FakeGh();
    const claimable = [
      issue(1, []), // product
      issue(2, ["security"]), // security major → front
      issue(3, ["discovery"]), // discovery major → front
      issue(4, ["prd-gap"]), // prd-gap major → product class (it IS the roadmap)
      issue(5, ["prd-gap", "minor"]), // minor → deferred
      issue(6, ["security", "minor"]), // minor → deferred
    ];
    const ordered = await prioritizeDiscoveries(cfg, claimable as any, {} as any, gh as any);
    expect(ordered.map((i: any) => i.number)).toEqual([2, 3, 1, 4]); // majors, then product; minors held back
  });
  test("with only deferred-class issues left, they flow (minors after majors)", async () => {
    const { prioritizeDiscoveries } = await import("../src/stages/intake");
    const cfg = parseRepoConfig({ repo: "acme/toy", models: { default: { provider: "x", model: "y" } } }, "t");
    const claimable = [issue(7, ["prd-gap", "minor"]), issue(8, ["security"])];
    const ordered = await prioritizeDiscoveries(cfg, claimable as any, {} as any, {} as any);
    expect(ordered.map((i: any) => i.number)).toEqual([8, 7]);
  });
});

describe("the npm client's acceptance verbs", () => {
  test("registered with usage help and required arity", async () => {
    const { run } = await import("../cli/bin/dark-factory.js");
    const help: string[] = [];
    expect(await run(["acceptance", "--help"], { ...silence(), out: (s) => help.push(String(s)) })).toBe(0);
    expect(help.join("\n")).toContain("prd-gap");
    expect(await run(["acceptance"], silence())).toBe(2); // missing SLUG (usage)
    expect(await run(["prd", "toy"], silence())).toBe(1); // missing --prd-file (error)
    expect(await run(["security-scan"], silence())).toBe(2);
    expect(await run(["host-tools", "--help"], { ...silence(), out: (s) => help.push(String(s)) })).toBe(0);
    expect(help.join("\n")).toContain("penthera");
  });
});

describe("buildAcceptancePrompt", () => {
  test("carries the PRD, the URL, the toolchain symlink line and the output contract", () => {
    const cfg = parseRepoConfig({ repo: "acme/toy", models: { default: { provider: "x", model: "y" } } }, "t");
    const p = buildAcceptancePrompt(cfg, {
      prd: "# PRD\n\n- deliverable",
      url: "http://127.0.0.1:8123",
      suiteSummary: "suite passed: 3 passed, 0 failed",
      outDir: "/tmp/out",
      authoring: false,
      inBox: true,
    });
    expect(p).toContain("# PRD");
    expect(p).toContain("http://127.0.0.1:8123");
    expect(p).toContain("## Design baseline");
    expect(p).toContain("DESIGN.md");
    expect(p).toContain("VERDICT: DELIVERED");
    expect(p).toContain("Last deterministic run: suite passed: 3 passed, 0 failed");
    expect(p).not.toContain("Repo operating rules (AGENTS.md)");
    // the extending walk is reminded of the e2e 0.23 config shape
    expect(p).toContain("satisfies E2EConfig");
    expect(p).toContain("never `defineConfig`");
    const pAgents = buildAcceptancePrompt(cfg, {
      prd: "# PRD\n\n- deliverable",
      url: "http://127.0.0.1:8123",
      suiteSummary: "suite passed: 3 passed, 0 failed",
      outDir: "/tmp/out",
      authoring: false,
      inBox: true,
      agentsDoc: "# Rules\n\nRun `bun test` before walking the product.\n",
    });
    expect(pAgents).toContain("## Repo operating rules (AGENTS.md)");
    expect(pAgents).toContain("Run `bun test` before walking the product.");
    // the prd-acceptance + agent-browser skills are inlined into the acceptance prompt
    expect(p).toContain("## REQUIRED SKILLS");
    expect(p).toContain("### SKILL: prd-acceptance");
    expect(p).toContain("# The PRD acceptance walk");
    expect(p).toContain("### SKILL: agent-browser");
    // the authoring branch names the LANE's toolchain path
    const p2 = buildAcceptancePrompt(cfg, { prd: "x", url: "u", suiteSummary: "s", outDir: "/o", authoring: true, inBox: true });
    expect(p2).toContain("AUTHOR one this run");
    expect(p2).toContain(boxToolchainDir());
    // the exact e2e >= 0.5 config shape (defineConfig was removed)
    expect(p2).toContain("satisfies E2EConfig");
    expect(p2).toContain("CONFIG_LOAD_FAILED");
    expect(p2).toContain(E2E_CONFIG_SHAPE);
    const p3 = buildAcceptancePrompt(cfg, { prd: "x", url: "u", suiteSummary: "s", outDir: "/o", authoring: true, inBox: false });
    expect(p3).toContain(hostToolchainDir());
  });
});

describe("validateAuthoredSuite (walk-authored e2e configs must load before install)", () => {
  function fakeToolchain(mode: "ok" | "configfail"): string {
    const dir = mkdtempSync(join(tmpdir(), "pdftc-"));
    mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
    const bin = join(dir, "node_modules", ".bin", "e2e");
    writeFileSync(
      bin,
      mode === "ok"
        ? "#!/bin/bash\necho 'tests/a.e2e.ts › a'\nexit 0\n"
        : "#!/bin/bash\necho \"CONFIG_LOAD_FAILED: The requested module 'e2e' does not provide an export named 'defineConfig'\" >&2\nexit 2\n"
    );
    chmodSync(bin, 0o755);
    return dir;
  }

  test("the script runs e2e list in every root that carries an e2e.config.ts", () => {
    const s = authoredSuiteListScript({ roots: ["/tmp/pdf-e2e-out", "e2e-out"], toolchainDir: "/opt/pdf-e2e", port: 8200 });
    expect(s).toContain("npx --no-install e2e list");
    expect(s).toContain('[ -f "$d/e2e.config.ts" ] || continue');
    expect(s).toContain("APP_URL='http://127.0.0.1:8200'");
    expect(s).toContain("SUITE_LIST_OK");
  });

  test("a root whose config fails to load fails with the runner's own error; a good one passes", async () => {
    const root = mkdtempSync(join(tmpdir(), "pdfsuite-"));
    writeFileSync(join(root, "e2e.config.ts"), "export default {};");
    expect((await validateAuthoredSuite({ lane: "host", roots: [root], toolchainDir: fakeToolchain("ok") })).ok).toBe(true);
    const bad = await validateAuthoredSuite({ lane: "host", roots: [root], toolchainDir: fakeToolchain("configfail") });
    expect(bad.ok).toBe(false);
    expect(bad.detail).toContain("CONFIG_LOAD_FAILED");
    expect(bad.detail).toContain("defineConfig");
  });

  test("a missing toolchain skips validation instead of refusing the suite", async () => {
    const root = mkdtempSync(join(tmpdir(), "pdfsuite-"));
    writeFileSync(join(root, "e2e.config.ts"), "export default {};");
    expect((await validateAuthoredSuite({ lane: "host", roots: [root], toolchainDir: join(root, "no-toolchain") })).ok).toBe(true);
  });
});

// ── the authoring safety net (multi-root in-box collection) ─────────────────

describe("collectSuiteFromBox (authoring safety net across candidate roots)", () => {
  const dirs: string[] = [];
  const tmp = () => {
    const d = mkdtempSync(join(tmpdir(), "pdfcollect-"));
    dirs.push(d);
    return d;
  };
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  /** A real tar (nested paths included) b64'd, as the box's find|tar would emit. */
  function tarB64(files: Record<string, string>): string {
    const dir = tmp();
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(join(dir, p, ".."), { recursive: true });
      writeFileSync(join(dir, p), c);
    }
    const names = Object.keys(files).map((f) => `'${f}'`).join(" ");
    return execSync(`tar czf - -C ${dir} ${names} | base64 -w0`).toString().trim();
  }
  const stubMachine = (tar: string | null) =>
    ({
      bash: async (script: string) => ({ code: 0, stdout: script.includes("find /tmp/pdf-e2e-out") ? (tar ?? "") : "", stderr: "", timedOut: false }),
    }) as any;

  test("finds suite files at several roots and KEEPS the tests/ layout (flattening re-created NO_TESTS)", async () => {
    const stateDir = tmp();
    const m = stubMachine(
      tarB64({
        // two different roots, same destination layout: tests/ survives both
        "e2e-out/tests/home.e2e.ts": "test('home', () => {});",
        "tmp/pdf-e2e-out/tests/e2e.config.ts": "export default {};",
      })
    );
    const got = await collectSuiteFromBox(m, stateDir, "toy");
    expect(got.got).toBe(true);
    const suite = join(stateDir, "repos", "toy", "e2e");
    // the framework's glob is tests/**/*.e2e.ts — the subdir must survive
    expect(existsSync(join(suite, "tests", "home.e2e.ts"))).toBe(true);
    expect(existsSync(join(suite, "tests", "e2e.config.ts"))).toBe(true);
    expect(existsSync(join(suite, "home.e2e.ts"))).toBe(false);
  });

  test("host-lane collection keeps a nested tests/ directory too", async () => {
    const stateDir = tmp();
    const outDir = join(stateDir, "scratch", "e2e-out");
    mkdirSync(join(outDir, "tests"), { recursive: true });
    writeFileSync(join(outDir, "tests", "a.e2e.ts"), "test('a', () => {});");
    writeFileSync(join(outDir, "e2e.config.ts"), "export default {};");
    expect(await collectFromHostDir(outDir, stateDir, "toy")).toBe(true);
    const suite = join(stateDir, "repos", "toy", "e2e");
    expect(existsSync(join(suite, "tests", "a.e2e.ts"))).toBe(true);
    expect(existsSync(join(suite, "e2e.config.ts"))).toBe(true);
  });

  test("an unapproved screens.json is not installed and the previous curated file survives", async () => {
    const stateDir = tmp();
    mkdirSync(join(stateDir, "repos", "toy"), { recursive: true });
    const screens = join(stateDir, "repos", "toy", "screens.json");
    writeFileSync(screens, JSON.stringify({ routes: [{ name: "old", path: "/old" }] }));
    const outDir = join(stateDir, "scratch", "e2e-out");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "screens.json"), JSON.stringify({ setup: "exit 5", routes: [{ name: "new", path: "/new" }] }));
    let seen: any;
    expect(await collectFromHostDir(outDir, stateDir, "toy", (raw) => ((seen = raw), false))).toBe(false);
    expect(seen.setup).toBe("exit 5");
    expect(loadScreensConfig(stateDir, "toy").routes.map((r) => r.path)).toEqual(["/old"]);
    expect(loadScreensConfig(stateDir, "toy").setup).toBeUndefined();

    expect(await collectFromHostDir(outDir, stateDir, "toy", () => true)).toBe(true);
    expect(loadScreensConfig(stateDir, "toy").routes.map((r) => r.path)).toEqual(["/new"]);
    expect(loadScreensConfig(stateDir, "toy").setup).toBe("exit 5");
  });

  test("box collection passes the authored screens.json through approval before installing", async () => {
    const stateDir = tmp();
    mkdirSync(join(stateDir, "repos", "toy"), { recursive: true });
    const screens = join(stateDir, "repos", "toy", "screens.json");
    writeFileSync(screens, JSON.stringify([{ name: "old", path: "/old" }]));
    const m = stubMachine(
      tarB64({
        "e2e-out/screens.json": JSON.stringify({ setup: "exit 6", routes: [{ name: "new", path: "/new" }] }),
        "e2e-out/tests/a.e2e.ts": "test('a', () => {});",
      })
    );
    let rejected = false;
    const got = await collectSuiteFromBox(m, stateDir, "toy", (raw: any) => {
      rejected = raw?.setup === "exit 6";
      return false;
    });
    expect(rejected).toBe(true);
    expect(got.got).toBe(true); // the suite still lands
    expect(loadScreensConfig(stateDir, "toy").routes.map((r) => r.path)).toEqual(["/old"]);
  });

  test("nothing in any root → got:false; the searched roots are named", async () => {
    const stateDir = tmp();
    const got = await collectSuiteFromBox(stubMachine(null), stateDir, "toy");
    expect(got.got).toBe(false);
    expect(got.where).toBe("");
    expect(BOX_AUTHORING_ROOTS).toContain("/tmp/pdf-e2e-out");
    expect(BOX_AUTHORING_ROOTS).not.toContain("."); // a product's own *.e2e.ts must not be swept into the gate
  });

  test("skipSuite still installs screens.json but leaves the existing suite untouched", async () => {
    const stateDir = tmp();
    const suite = join(stateDir, "repos", "toy", "e2e");
    mkdirSync(join(suite, "tests"), { recursive: true });
    writeFileSync(join(suite, "tests", "old.e2e.ts"), "test('old', () => {});");
    const m = stubMachine(
      tarB64({
        "e2e-out/screens.json": JSON.stringify([{ name: "new", path: "/new" }]),
        "e2e-out/tests/new.e2e.ts": "test('new', () => {});",
      })
    );
    const got = await collectSuiteFromBox(m, stateDir, "toy", undefined, { skipSuite: true });
    expect(got.got).toBe(false);
    expect(existsSync(join(suite, "tests", "old.e2e.ts"))).toBe(true);
    expect(existsSync(join(suite, "tests", "new.e2e.ts"))).toBe(false);
    expect(loadScreensConfig(stateDir, "toy").routes.map((r) => r.path)).toEqual(["/new"]);
  });

  test("a tar with no suite-shaped files copies nothing", async () => {
    const stateDir = tmp();
    const m = stubMachine(tarB64({ "scratch/notes.txt": "the agent wrote prose here" }));
    const got = await collectSuiteFromBox(m, stateDir, "toy");
    expect(got.got).toBe(false);
    expect(existsSync(join(stateDir, "repos", "toy", "e2e"))).toBe(false);
  });
});

// ── PR evidence comment (report-only, verify-time) ──────────────────────────

describe("evidenceComment (the PR's acceptance evidence)", () => {
  const greenE2e = { pass: true, summary: "suite passed: 21 passed, 0 failed" };
  const cleanScan = { pass: true, summary: "0 finding(s) at or above medium (of 12 scanned) — nothing to fix" };
  const dirtyScan = { pass: false, summary: "2 finding(s) at or above high (of 12 scanned) — needs attention" };

  test("green on both lanes reads as two checkmarks", () => {
    const c = evidenceComment({ attempt: 2, floor: "medium", mayDetailSecurity: true, e2e: greenE2e, security: cleanScan });
    expect(c).toContain("## Acceptance evidence — verify (attempt 2)");
    expect(c).toContain("🧪 **e2e gate**: ✅ suite passed: 21 passed, 0 failed");
    expect(c).toContain("🔒 **penthera** (branch): ✅ 0 finding(s)");
    expect(c).toContain("Report-only evidence posted at verify time");
  });

  test("failing e2e tests are listed (repair input), capped at five", () => {
    const failures = Array.from({ length: 7 }, (_, i) => ({ file: `tests/a.e2e.ts`, testId: `t${i}`, status: "failed" }));
    const c = evidenceComment({ floor: "medium", mayDetailSecurity: true, e2e: { pass: false, summary: "suite failed: 19 passed, 7 failed", failures }, security: cleanScan });
    expect(c).toContain("❌ suite failed");
    expect(c).toContain("`tests/a.e2e.ts :: t4`");
    expect(c).toContain("… and 2 more");
    expect(c).not.toContain("t5`");
  });

  test("infra skip reads as a retry, never a failure", () => {
    const c = evidenceComment({ floor: "medium", mayDetailSecurity: true, e2e: { pass: false, summary: "no parsable e2e report (rc 2) — runner log: NO_TESTS (collection)" }, security: cleanScan });
    expect(c).toContain("⏭️ no parsable e2e report");
    expect(c).toContain("the next lap retries");
  });

  test("findings WITHHOLD details only for an explicit security_public: false repo", () => {
    const pub = evidenceComment({ floor: "medium", mayDetailSecurity: false, e2e: greenE2e, security: dirtyScan });
    expect(pub).toContain("details withheld (this repo sets `security_public: false`)");
    const priv = evidenceComment({ floor: "medium", mayDetailSecurity: true, e2e: greenE2e, security: dirtyScan });
    expect(priv).toContain("⚠️ 2 finding(s) at or above high");
    expect(priv).toContain("post-merge audit on merged main files the findings");
  });

  test("scan errors and not-run states are honest", () => {
    const c = evidenceComment({ floor: "medium", mayDetailSecurity: true, e2e: greenE2e, security: { pass: false, summary: "scan errored", note: "npx timeout" } });
    expect(c).toContain("⚠️ scan errored");
    const off = evidenceComment({ floor: "medium", mayDetailSecurity: true, e2e: null, security: null });
    expect(off).toContain("_did not run_ — no authored suite yet");
    expect(off).toContain("acceptance.security off");
  });
  test("a kind:\"error\" scan result never claims findings will be filed (M1)", () => {
    const c = evidenceComment({ floor: "medium", mayDetailSecurity: true, e2e: greenE2e, security: { pass: false, summary: "scan errored", note: "unparsable report (exit 2)", kind: "error" } });
    expect(c).toContain("⚠️ scan errored — unparsable report (exit 2)");
    expect(c).not.toContain("files the findings as issues");
  });
  test("a skipped scan (another gate failed) is worded as such, not as a config off", () => {
    const c = evidenceComment({ floor: "medium", mayDetailSecurity: true, e2e: null, security: null });
    expect(c).toContain("or another gate already failed this lap");
  });

  const bundle = (urls: Record<string, string>, publishNote?: string): EvidenceBundle => ({
    run: "verify-7-2-2026-12-11T00-00-00-000Z",
    dir: "/state/repos/toy/evidence/verify-7-2-2026-12-11T00-00-00-000Z",
    urls,
    publishNote,
    manifest: {
      schema: 1,
      slug: "toy",
      run: "verify-7-2-2026-12-11T00-00-00-000Z",
      kind: "verify",
      issue: 7,
      attempt: 2,
      at: "2026-12-11T00:00:00.000Z",
      suite: {
        status: "failed",
        passed: 1,
        failed: 1,
        flaky: 0,
        skipped: 0,
        tests: [
          { file: "tests/a.e2e.ts", testId: "opens", status: "passed", durationMs: 1200 },
          { file: "tests/a.e2e.ts", testId: "checks out", status: "failed", durationMs: 800, error: "expected 200" },
        ],
        failures: [{ file: "tests/a.e2e.ts", testId: "checks out", status: "failed", error: "expected 200" }],
        artifacts: [{ kind: "screenshot", path: "x/001-failure.png", testId: "checks out", status: "failed", storedPath: "artifacts/001-failure.png" }],
      },
      artifacts: [{ kind: "screenshot", path: "x/001-failure.png", testId: "checks out", status: "failed", storedPath: "artifacts/001-failure.png" }],
      tour: [{ route: "/", name: "home", path: "tour/01-home.png", viewport: "desktop", bytes: 123 }],
      notes: [],
    },
  });

  test("visual evidence: inline failure screenshot, tour grid, per-test table", () => {
    const c = evidenceComment({
      floor: "medium",
      mayDetailSecurity: true,
      e2e: {
        pass: false,
        summary: "suite failed: 1 passed, 1 failed",
        evidence: bundle({
          "artifacts/001-failure.png": "https://cdn.example/evidence/toy/run/artifacts/001-failure.png?sig=abc",
          "tour/01-home.png": "https://cdn.example/evidence/toy/run/tour/01-home.png?sig=1",
        }),
      },
      security: cleanScan,
    });
    expect(c).toContain("### Visual evidence");
    expect(c).toContain('<img src="https://cdn.example/evidence/toy/run/artifacts/001-failure.png');
    expect(c).toContain("expected 200");
    expect(c).toContain("UI tour — 1 screenshot");
    expect(c).toContain('<img src="https://cdn.example/evidence/toy/run/tour/01-home.png');
    expect(c).toContain("Per-test results — 2 tests");
    expect(c).toContain("checks out");
    expect(c).toContain("Evidence run `verify-7-2-");
  });

  test("no bucket: names the host directory instead of pretending the images exist", () => {
    const c = evidenceComment({
      floor: "medium",
      mayDetailSecurity: true,
      e2e: { pass: true, summary: "suite passed: 1 passed, 0 failed", evidence: bundle({}, "no evidence bucket configured (EVIDENCE_S3_*)") },
      security: cleanScan,
    });
    expect(c).toContain("no evidence bucket configured (EVIDENCE_S3_*)");
    expect(c).toContain("Evidence run `verify-7-2-");
    expect(c).toContain("No published tour images");
    expect(c).not.toContain("<img src=");
  });
});

// ── boxd bake ───────────────────────────────────────────────────────────────

describe("bakeBoxd (fake boxd org, real bootstrap over the exec wrapper)", () => {
  const dirs: string[] = [];
  const tmp = () => {
    const d = mkdtempSync(join(tmpdir(), "pdfboxdbake-"));
    dirs.push(d);
    return d;
  };

  /** A fake boxd org. The CLONE payload runs for real (bootstrapScriptFor
   *  over the genuine exec wrapper, against a local bare origin); the
   *  browser-toolchain payload is intercepted — apt/npm/playwright never run
   *  in tests (the real script's verdict came from the live instabox bake). */
  function fakeBoxd(o: { toolchain?: "ok" | "fail"; snapAfterCapture?: "ready" | "failed" | "pending"; preExisting?: Record<string, any> } = {}) {
    const machines: any[] = [];
    const snaps: Record<string, any> = { ...(o.preExisting ?? {}) };
    const captures: string[] = [];
    const frame = (nonce: string, rc: number, out: string, err = "") =>
      `PDFRC-${nonce}:${rc}\nPDFO-${nonce}-START\n${out}\nPDFO-${nonce}-END\nPDFE-${nonce}-START\n${err}\nPDFE-${nonce}-END`;
    const client = {
      machines: {
        list: async () => ({ machines: machines.map((m) => ({ ...m })) }),
        create: async (spec: any) => {
          const m = { id: `m-${machines.length + 1}`, name: spec.name, fromSnapshot: spec.fromSnapshot, labels: spec.labels };
          machines.push(m);
          return { ...m };
        },
        waitUntilReady: async () => {},
        delete: async (id: string) => {
          const i = machines.findIndex((m) => m.id === id);
          if (i >= 0) machines.splice(i, 1);
        },
        exec: async (_id: string, p: any) => {
          const wrapped = String(p.command[2]); // ["bash", "-c", <wrapped>]
          const nonce = wrapped.match(/PDFRC-([A-Za-z0-9]+):/)![1];
          const outer = Buffer.from(wrapped.match(/printf %s '([A-Za-z0-9+/=]+)'/)![1], "base64").toString("utf8");
          // bake payloads nest the real script one level:
          // "set -eu\nprintf %s <b64> | base64 -d | bash"
          const nested = outer.match(/printf %s ([A-Za-z0-9+/=]+) \| base64 -d/);
          const inner = nested ? Buffer.from(nested[1], "base64").toString("utf8") : "";
          if (inner.includes("/opt/pdf-e2e")) {
            // the browser toolchain payload: intercepted, never executed
            if ((o.toolchain ?? "ok") === "fail") return { stdout: frame(nonce, 1, "", "apt-get: simulated platform failure") };
            return { stdout: frame(nonce, 0, "NODE_OK v22\nCHROME_OK system\nTOOLCHAIN_OK") };
          }
          const proc = Bun.spawnSync(["bash", "-c", wrapped], { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...p.env } });
          return { stdout: proc.stdout.toString() };
        },
      },
      snapshots: {
        create: async (_machine: string, name: string) => {
          captures.push(name);
          const prev = snaps[name];
          snaps[name] = { id: `s-${name}`, name, version: (prev?.version ?? 0) + 1, status: o.snapAfterCapture ?? "pending", sizeBytes: 0, createdAt: null };
          return { ...snaps[name] };
        },
        get: async (name: string) => {
          const s = snaps[name];
          if (!s) throw new Error(`snapshot ${name} not found`);
          if (s.status === "pending") {
            s.status = "ready";
            s.sizeBytes = 8 * 2 ** 30;
          }
          return { ...s };
        },
        list: async () => ({ snapshots: Object.values(snaps) }),
      },
      _machines: machines,
      _snaps: snaps,
      _captures: captures,
    };
    return client;
  }

  /** Real state dir + repo config + a local bare origin with one commit. */
  function world(o: { snapshot?: string; acceptance?: boolean }) {
    const dir = tmp();
    const stateDir = join(dir, "state");
    mkdirSync(join(stateDir, "repos", "boxy"), { recursive: true });
    const origin = join(dir, "origin.git");
    const seed = join(dir, "seed");
    execSync(`git init -q --bare -b main ${origin}`);
    execSync(`git init -q -b main ${seed}`);
    writeFileSync(join(seed, "app.js"), "console.log('hi');\n");
    execSync(`git -C ${seed} add -A && git -C ${seed} -c user.email=t@x -c user.name=t commit -qm one && git -C ${seed} push -q ${origin} main`);
    const cfg = {
      repo: "techafreshh/boxy",
      slug: "boxy",
      default_branch: "main",
      origin_url: origin, // a local bare repo: the clone runs for real, no network
      models: { default: { provider: "meta", model: "muse-spark-1.3-contributor", fallback: [] } },
      env: { mode: "boxd", boxd: { repo_dir: join(dir, "repo"), ...(o.snapshot ? { snapshot: o.snapshot } : {}) } },
      // e2e is ON by default now, so "acceptance off" must say so explicitly
      ...(o.acceptance === false
        ? { acceptance: { e2e: false, prd_check: false, security: false } }
        : { acceptance: { e2e: true, prd_check: true, security: false } }),
    };
    writeFileSync(join(stateDir, "repos", "boxy", "config.json"), JSON.stringify(cfg, null, 2));
    return { stateDir, origin, dir };
  }

  slowTest("first bake: boots the shared base, clones for real, captures <slug>-base, names it in the config", async () => {
    const w = world({});
    const client = fakeBoxd();
    const r = await opsBake(w.stateDir, "boxy", { boxdClient: client as any });
    expect(r.platform).toBe("boxd");
    expect(r.snapshot).toBe("boxy-base");
    expect(r.config_updated).toBe(true);
    expect(r.rootSizeBytes).toBe(8 * 2 ** 30);
    expect(client._captures).toEqual(["boxy-base"]);
    // the machine booted from the resolved shared boxd base and is gone after
    expect(client._machines).toHaveLength(0);
    expect(client._snaps["boxy-base"].status).toBe("ready");
    const cfgAfter = JSON.parse(readFileSync(join(w.stateDir, "repos", "boxy", "config.json"), "utf8"));
    expect(cfgAfter.env.boxd.snapshot).toBe("boxy-base");
    const log = readFileSync(join(w.stateDir, "laps.log"), "utf8");
    expect(log).toContain("booting boxd machine pdf-bake-boxy from snapshot factory-base-boxd-r1");
    expect(log).toContain("installing the browser toolchain (acceptance on)");
    expect(log).toContain("snapshot boxy-base ready (8 GiB)");
  });

  slowTest("the clone really ran: the repo dir holds the pushed file (bootstrapScriptFor over the exec wrapper)", async () => {
    const w = world({});
    const client = fakeBoxd();
    await opsBake(w.stateDir, "boxy", { boxdClient: client as any });
    const cloned = client._machines.length === 0; // only a marker: inspect via the recorded payload path instead
    void cloned;
    // the fake executes payloads against the REAL filesystem — the clone
    // landed in the configured repo_dir under the test's own HOME
    expect(existsSync(join(w.dir, "repo", ".git"))).toBe(true);
    expect(readFileSync(join(w.dir, "repo", "app.js"), "utf8")).toContain("hi");
  });

  slowTest("enrichment re-bake: re-saves under the config's own name, bumps the version, config untouched", async () => {
    const w = world({ snapshot: "boxy-base" });
    const client = fakeBoxd({ preExisting: { "boxy-base": { id: "s-old", name: "boxy-base", version: 3, status: "ready", sizeBytes: 4 * 2 ** 30, createdAt: null } } });
    const r = await opsBake(w.stateDir, "boxy", { boxdClient: client as any });
    expect(r.snapshot).toBe("boxy-base");
    expect(r.config_updated).toBe(false);
    expect(client._captures).toEqual(["boxy-base"]);
    expect(client._snaps["boxy-base"].version).toBe(4); // boxd versions re-saves latest-only
    const cfgAfter = JSON.parse(readFileSync(join(w.stateDir, "repos", "boxy", "config.json"), "utf8"));
    expect(cfgAfter.env.boxd.snapshot).toBe("boxy-base");
  });

  slowTest("a shared-base alias is layered: boots it, saves <slug>-base, switches the config", async () => {
    const w = world({ snapshot: "browser-base" });
    writeFileSync(join(w.stateDir, "base-snapshot.json"), JSON.stringify({ "browser-base": { platforms: { boxd: { snapshot: "factory-base-r4-browser" } }, bakedAt: "t", template: "t", contents: "c" } }));
    const client = fakeBoxd();
    const r = await opsBake(w.stateDir, "boxy", { boxdClient: client as any });
    expect(r.snapshot).toBe("boxy-base");
    expect(r.config_updated).toBe(true);
    expect(client._captures).toEqual(["boxy-base"]);
    expect(client._machines).toHaveLength(0);
    const cfgAfter = JSON.parse(readFileSync(join(w.stateDir, "repos", "boxy", "config.json"), "utf8"));
    expect(cfgAfter.env.boxd.snapshot).toBe("boxy-base");
    const log = readFileSync(join(w.stateDir, "laps.log"), "utf8");
    expect(log).toContain("booting boxd machine pdf-bake-boxy from snapshot factory-base-r4-browser");
    expect(log).toContain("layering on the base — saves boxy-base");
  });

  slowTest("a failing toolchain smoke fails the bake loudly and deletes the machine", async () => {
    const w = world({});
    const client = fakeBoxd({ toolchain: "fail" });
    await expect(opsBake(w.stateDir, "boxy", { boxdClient: client as any })).rejects.toThrow(/browser toolchain bake failed/);
    expect(client._machines).toHaveLength(0);
    expect(client._captures).toHaveLength(0);
  });

  slowTest("a snapshot that never lands (stuck pending) times out with the configured deadline", async () => {
    const w = world({});
    const client = fakeBoxd({ snapAfterCapture: "pending" });
    // the fake flips pending→ready on get; pin it stuck by re-asserting pending
    const realGet = client.snapshots.get.bind(client.snapshots);
    (client as any).snapshots.get = async (name: string) => ({ ...(await realGet(name)), status: "pending" });
    process.env.PDF_BOXD_SNAPSHOT_TIMEOUT_MS = "1500";
    process.env.PDF_BOXD_SNAPSHOT_POLL_MS = "200";
    try {
      await expect(opsBake(w.stateDir, "boxy", { boxdClient: client as any })).rejects.toThrow(/still pending after 0 min/);
    } finally {
      delete process.env.PDF_BOXD_SNAPSHOT_TIMEOUT_MS;
      delete process.env.PDF_BOXD_SNAPSHOT_POLL_MS;
    }
    expect(client._machines).toHaveLength(0); // the finally-block delete ran
  });

  test("a platform-side capture failure fails the bake, machine still cleaned up", async () => {
    const w = world({});
    const client = fakeBoxd({ snapAfterCapture: "failed" });
    await expect(opsBake(w.stateDir, "boxy", { boxdClient: client as any })).rejects.toThrow(/failed platform-side/);
    expect(client._machines).toHaveLength(0);
  });

  test("acceptance off: no toolchain install receipt, capture still happens", async () => {
    const w = world({ acceptance: false });
    const client = fakeBoxd();
    const r = await opsBake(w.stateDir, "boxy", { boxdClient: client as any });
    expect(r.snapshot).toBe("boxy-base");
    const log = readFileSync(join(w.stateDir, "laps.log"), "utf8");
    expect(log).not.toContain("installing the browser toolchain");
  });

  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
});

// silence the unused import for the security-scan runner (its fail-closed
// path is exercised by the parsers above; a live npx run stays a manual check)
void runSecurityScan;
void silence;
