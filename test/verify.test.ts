import { afterEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeVerifyEvidence, runVerify } from "../src/stages/verify";
import { parseRepoConfig } from "../src/config";

let dir: string | null = null;
afterEach(() => {
  if (dir) {
    rmSync(dir, { recursive: true, force: true });
    dir = null;
  }
});

describe("writeVerifyEvidence (provenance sidecars, archon-steal #6)", () => {
  test("records shas, issue, and full probe evidence as JSON", () => {
    dir = mkdtempSync(join(tmpdir(), "pdfev-"));
    const p = writeVerifyEvidence(dir, "toy", 3, {
      attempt: 1,
      pr: 7,
      worktreeHead: "a".repeat(40),
      prHead: "b".repeat(40),
      failures: [{ gate: "runtime", detail: "probe x failed" }],
      scenarios: [{ name: "runtime", pass: false, error: undefined, results: [{ id: "x", description: "d", pass: false, detail: "no match", command: "curl", body: "bad" }] }],
    });
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    expect(parsed.prHead).toBe("b".repeat(40));
    expect(parsed.worktreeHead).toBe("a".repeat(40));
    expect(parsed.issue).toBe(3);
    expect(parsed.pr).toBe(7);
    expect(parsed.failures[0].gate).toBe("runtime");
    expect(parsed.scenarios[0].results[0].body).toBe("bad");
    expect(parsed.recordedAt).toBeTruthy();
  });

  test("paths are unique per attempt AND per write — first failure evidence survives retries", () => {
    dir = mkdtempSync(join(tmpdir(), "pdfev-"));
    const data = { attempt: 1, pr: null, worktreeHead: null, prHead: null, failures: [], scenarios: [] };
    const p1 = writeVerifyEvidence(dir, "toy", 1, { ...data, attempt: 1 });
    const p2 = writeVerifyEvidence(dir, "toy", 1, { ...data, attempt: 2 });
    const p3 = writeVerifyEvidence(dir, "toy", 1, { ...data, attempt: 1 });
    expect(new Set([p1, p2, p3]).size).toBe(3);
    expect(existsSync(p1) && existsSync(p2) && existsSync(p3)).toBe(true);
  });
});

describe("runVerify secret-leak gate", () => {
  test("a committed declared secret fails the lap and the error carries the NAME only", async () => {
    dir = mkdtempSync(join(tmpdir(), "pdfleak-"));
    const origin = join(dir, "origin.git");
    const wt = join(dir, "wt");
    const state = join(dir, "state");
    execSync(`git init --bare ${origin}`);
    mkdirSync(wt, { recursive: true });
    execSync("git init -b main", { cwd: wt });
    execSync("git config user.email t@t.io && git config user.name T", { cwd: wt });
    writeFileSync(join(wt, "app.txt"), "base\n");
    execSync("git add -A && git commit -m base", { cwd: wt });
    execSync(`git remote add origin ${origin}`, { cwd: wt });
    execSync("git push -u origin main", { cwd: wt });
    mkdirSync(join(state, "repos", "toy"), { recursive: true });
    writeFileSync(join(state, "repos", "toy", "secrets.env"), "STRIPE_KEY=sk_live_LEAK_1234\n");
    const cfg = parseRepoConfig(
      { repo: "acme/toy", models: { default: { provider: "x", model: "y" } }, scenario: { ports: [] }, env: { mode: "host" }, secrets: ["STRIPE_KEY"] },
      "test"
    );
    const gh = { prHeadSha: async () => null } as any;

    execSync("git checkout -b factory/issue-1", { cwd: wt });
    writeFileSync(join(wt, "leak.js"), "const key = 'sk_live_LEAK_1234';\n");
    execSync("git add -A && git commit -m leak", { cwd: wt });
    const dirty = await runVerify(cfg, gh, { stateDir: state, issue: 1, worktree: wt, pr: null });
    const leak = dirty.failures.find((f) => f.gate === "secret-leak");
    expect(leak).toBeDefined();
    expect(leak!.detail).toContain("STRIPE_KEY");
    expect(JSON.stringify(dirty)).not.toContain("sk_live_LEAK_1234");

    execSync("git checkout main && git checkout -b factory/issue-2", { cwd: wt });
    writeFileSync(join(wt, "clean.txt"), "ok\n");
    execSync("git add -A && git commit -m clean", { cwd: wt });
    const clean = await runVerify(cfg, gh, { stateDir: state, issue: 2, worktree: wt, pr: null });
    expect(clean.failures.some((f) => f.gate === "secret-leak")).toBe(false);

    // a PR that REMOVES a previously committed secret is cleanup, not a new
    // leak: the diff line starts with '-' and the added-lines gate ignores it
    execSync("git checkout main", { cwd: wt });
    writeFileSync(join(wt, "legacy.txt"), "STRIPE_KEY=sk_live_LEAK_1234\n");
    execSync("git add -A && git commit -m legacy", { cwd: wt });
    execSync("git push", { cwd: wt });
    execSync("git checkout -b factory/issue-3", { cwd: wt });
    execSync("git rm legacy.txt", { cwd: wt });
    execSync("git commit -m remove-legacy", { cwd: wt });
    const removal = await runVerify(cfg, gh, { stateDir: state, issue: 3, worktree: wt, pr: null });
    expect(removal.failures.some((f) => f.gate === "secret-leak")).toBe(false);
  }, 30000);
});
