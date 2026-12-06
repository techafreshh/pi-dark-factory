import { afterAll, describe, expect, test } from "bun:test";
import { runScenarioInMachine, type ScenarioSpec, type MachineScenarioTarget } from "../src/scenario";
import { runSuiteInLane } from "../src/stages/acceptance";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sh } from "../src/sh";

const scratchRoot = mkdtempSync(join(tmpdir(), "pdfscnm-"));
afterAll(() => rmSync(scratchRoot, { recursive: true, force: true }));

/** The transport seam as the lap machine now presents it: bash(script, ms).
 *  The fake runs the "remote" script locally — the same pattern the
 *  machine-mode tick tests use via PDF_SSH_BIN, but through the new seam. */
function localBashTarget(repoDir: string): MachineScenarioTarget {
  return {
    bash: async (script: string, timeoutMs?: number) => {
      const res = await sh(["bash", "-c", script], { input: "", timeoutMs: timeoutMs ?? 600000 });
      return { code: res.code, stdout: res.stdout, stderr: res.stderr, timedOut: res.timedOut };
    },
    repoDir,
  };
}

describe("runSuiteInLane (e2e toolchain lane — review finding: the box script ignored the secrets prefix)", () => {
  test("box lane hands the runner a script with the repo's exports BEFORE the runner command", async () => {
    let seen = "";
    const res = await runSuiteInLane({
      lane: "box",
      port: 8123,
      suiteDir: "/tmp/suite",
      timeoutMs: 1000,
      secretsExports: "export STRIPE_KEY='sk_suite'\nexport RESEND_KEY='r'",
      machineBash: async (script) => {
        seen = script;
        return { code: 1, stdout: "PDFE2ERC=1\nPDFE2ENOREPORT\n", stderr: "", timedOut: false };
      },
    });
    expect(seen).toContain("export STRIPE_KEY='sk_suite'");
    expect(seen.indexOf("export STRIPE_KEY")).toBeLessThan(seen.indexOf("npx --no-install e2e run"));
    expect(res.pass).toBe(false); // the stub emitted no report
  });

  test("box lane without secrets keeps the exact pre-feature script (no empty prefix)", async () => {
    let seen = "";
    await runSuiteInLane({
      lane: "box",
      port: 8123,
      suiteDir: "/tmp/suite",
      timeoutMs: 1000,
      machineBash: async (script) => {
        seen = script;
        return { code: 1, stdout: "", stderr: "", timedOut: false };
      },
    });
    expect(seen.startsWith("export PORT=8123")).toBe(true);
    expect(seen).not.toContain("STRIPE_KEY");
  });
});

describe("runScenarioInMachine (in-box exec channel — no ssh -L, bi-ai-ui 2026-10-26)", () => {
  test("readiness + probes + teardown all run over the bash seam: green path", async () => {
    const dir = mkdtempSync(join(scratchRoot, "machine-"));
    const picker = Bun.serve({ port: 0, fetch: () => new Response("x") });
    const port = picker.port!;
    picker.stop(true);
    const spec: ScenarioSpec = {
      name: "runtime-machine",
      port,
      start: "python3 -m http.server $PORT --bind 127.0.0.1",
      readiness_path: "/",
      probes: [
        {
          id: "root-200",
          description: "root answers 200",
          command: "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/",
          expect: "status:200 max_ms:8000",
        },
      ],
    };
    const result = await runScenarioInMachine(
      spec,
      localBashTarget(dir),
      { readinessSeconds: 20, defaultProbeMs: 8000, key: "testm", reservedPorts: [port] }
    );
    expect(result.pass).toBe(true);
    expect(result.results[0].pass).toBe(true);
  }, 60000);

  test("the repo's secrets are exported into every in-box scenario command (the box's only env channel)", async () => {
    const dir = mkdtempSync(join(scratchRoot, "machine-secrets-"));
    const picker = Bun.serve({ port: 0, fetch: () => new Response("x") });
    const port = picker.port!;
    picker.stop(true);
    const spec: ScenarioSpec = {
      name: "runtime-machine-secrets",
      port,
      // the "product" records what its own process can see; setup runs in the repo dir
      setup: "printenv STRIPE_KEY > setup-saw.txt || echo absent > setup-saw.txt",
      start: "python3 -m http.server $PORT --bind 127.0.0.1",
      readiness_path: "/",
      probes: [
        { id: "secret-env", description: "setup saw the repo's secret", command: "cat setup-saw.txt", expect: "body_contains:sk_test_123" },
        // an empty value is NOT exported (it means unset everywhere else too)
        { id: "empty-not-exported", description: "an empty secret exports nothing", command: "printenv EMPTY_KEY || echo absent", expect: "body_contains:absent" },
      ],
    };
    const result = await runScenarioInMachine(spec, localBashTarget(dir), {
      readinessSeconds: 20,
      defaultProbeMs: 8000,
      key: "testmsec",
      reservedPorts: [port],
      secrets: { STRIPE_KEY: "sk_test_123", EMPTY_KEY: "" },
    });
    expect(result.pass).toBe(true);
    expect(result.results.map((r) => r.pass)).toEqual([true, true]);
  }, 60000);

  test("a server that never comes up reports ITSELF as down — no host mapping exists to blame", async () => {
    const dir = mkdtempSync(join(scratchRoot, "machine-dead-"));
    const picker = Bun.serve({ port: 0, fetch: () => new Response("x") });
    const port = picker.port!;
    picker.stop(true);
    const spec: ScenarioSpec = {
      name: "runtime-machine",
      port,
      start: "sleep 300", // listens on nothing
      probes: [],
    };
    const result = await runScenarioInMachine(
      spec,
      localBashTarget(dir),
      { readinessSeconds: 6, defaultProbeMs: 4000, key: "testdead", reservedPorts: [port] }
    );
    expect(result.pass).toBe(false);
    expect(result.error).toContain("its OWN loopback inside the machine");
  }, 60000);
});
