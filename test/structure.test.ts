import { afterEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_QUALITY,
  classifyPath,
  evaluateStructure,
  globMatch,
  resolveQuality,
  runStructureGate,
  structureBudgetText,
  type StructureFileStat,
} from "../src/structure";

const stat = (over: Partial<StructureFileStat>): StructureFileStat => ({
  path: "src/app.ts",
  kind: "source",
  action: "modified",
  before: 100,
  after: 100,
  delta: 0,
  cap: DEFAULT_QUALITY.max_file_lines,
  over: false,
  soft: false,
  ...over,
});

describe("classifyPath", () => {
  test("source, test, generated, data and unknown extensions", () => {
    expect(classifyPath("server/src/app.ts", DEFAULT_QUALITY).kind).toBe("source");
    expect(classifyPath("web/src/App.tsx", DEFAULT_QUALITY).kind).toBe("source");
    expect(classifyPath("server/test/rbac.test.ts", DEFAULT_QUALITY).kind).toBe("test");
    expect(classifyPath("web/src/App.test.tsx", DEFAULT_QUALITY).kind).toBe("test");
    expect(classifyPath("server/tests/helpers.ts", DEFAULT_QUALITY).kind).toBe("test");
    expect(classifyPath("pkg/foo_test.go", DEFAULT_QUALITY).kind).toBe("test");
    expect(classifyPath("test_thing.py", DEFAULT_QUALITY).kind).toBe("test");
    expect(classifyPath("src/App.d.ts", DEFAULT_QUALITY).kind).toBe("exempt");
    expect(classifyPath("dist/app.js", DEFAULT_QUALITY).kind).toBe("exempt");
    expect(classifyPath("server/node_modules/x/index.js", DEFAULT_QUALITY).kind).toBe("exempt");
    expect(classifyPath("src/api.generated.ts", DEFAULT_QUALITY).kind).toBe("exempt");
    expect(classifyPath("docs/guide.md", DEFAULT_QUALITY).kind).toBe("exempt");
    expect(classifyPath("package-lock.json", DEFAULT_QUALITY).kind).toBe("exempt");
    expect(classifyPath("data/rows.csv", DEFAULT_QUALITY).kind).toBe("exempt"); // not code
  });

  test("an explicit demo/ dir is still source — only the configured exempt globs exempt", () => {
    expect(classifyPath("src/demo/app.ts", DEFAULT_QUALITY).kind).toBe("source");
  });
});

describe("globMatch", () => {
  test("**/ matches zero or more directories; * stays inside a segment", () => {
    expect(globMatch("dist/x.js", "**/dist/**")).toBe(true);
    expect(globMatch("server/dist/x.js", "**/dist/**")).toBe(true);
    expect(globMatch("src/x.d.ts", "**/*.d.ts")).toBe(true);
    expect(globMatch("README.md", "**/*.md")).toBe(true);
    expect(globMatch("docs/a/b.md", "**/*.md")).toBe(true);
    expect(globMatch("a/b.ts", "*.ts")).toBe(false);
    expect(globMatch("a.ts", "*.ts")).toBe(true);
  });
});

describe("evaluateStructure (the ratchet)", () => {
  test("a new source file over the new-file cap fails; under it passes", () => {
    expect(evaluateStructure(stat({ action: "created", before: 0, after: 900, delta: 900 }), DEFAULT_QUALITY).failure).toBeDefined();
    expect(evaluateStructure(stat({ action: "created", before: 0, after: 700, delta: 700 }), DEFAULT_QUALITY).failure).toBeUndefined();
  });

  test("crossing the cap fails; staying under it passes", () => {
    expect(evaluateStructure(stat({ before: 780, after: 820, delta: 40 }), DEFAULT_QUALITY).failure).toBeDefined();
    expect(evaluateStructure(stat({ before: 700, after: 800, delta: 100 }), DEFAULT_QUALITY).failure).toBeUndefined();
  });

  test("an already-over-cap file may shrink or stay flat, never grow", () => {
    expect(evaluateStructure(stat({ before: 900, after: 910, delta: 10 }), DEFAULT_QUALITY).failure).toBeDefined();
    expect(evaluateStructure(stat({ before: 900, after: 900, delta: 0 }), DEFAULT_QUALITY).failure).toBeUndefined();
    expect(evaluateStructure(stat({ before: 900, after: 880, delta: -20 }), DEFAULT_QUALITY).failure).toBeUndefined();
    // still over the cap: visible as a warning, never a failure
    expect(evaluateStructure(stat({ before: 900, after: 880, delta: -20 }), DEFAULT_QUALITY).warning).toContain("keep extracting");
  });

  test("the test cap is separate and append-tolerant", () => {
    const testStat = (over: Partial<StructureFileStat>) =>
      stat({ path: "server/test/big.test.ts", kind: "test", cap: DEFAULT_QUALITY.max_test_lines, ...over });
    expect(evaluateStructure(testStat({ before: 1400, after: 1600, delta: 200 }), DEFAULT_QUALITY).failure).toBeDefined();
    expect(evaluateStructure(testStat({ before: 900, after: 1000, delta: 100 }), DEFAULT_QUALITY).failure).toBeUndefined();
    expect(evaluateStructure(testStat({ before: 1600, after: 1500, delta: -100 }), DEFAULT_QUALITY).failure).toBeUndefined();
  });

  test("deleted, binary and exempt files are silent", () => {
    expect(evaluateStructure(stat({ action: "deleted", before: 2000, after: 0, delta: -2000 }), DEFAULT_QUALITY).failure).toBeUndefined();
    expect(evaluateStructure(stat({ after: null, before: 2000 }), DEFAULT_QUALITY).failure).toBeUndefined();
    expect(evaluateStructure(stat({ kind: "exempt", after: 5000 }), DEFAULT_QUALITY).failure).toBeUndefined();
  });

  test("soft budget warns without failing", () => {
    const v = evaluateStructure(stat({ before: 100, after: 500, delta: 400 }), DEFAULT_QUALITY);
    expect(v.failure).toBeUndefined();
    expect(v.warning).toContain("soft budget");
  });
});

describe("resolveQuality", () => {
  test("defaults, overrides, and an explicit empty exempt list", () => {
    expect(resolveQuality({}).max_file_lines).toBe(800);
    expect(resolveQuality({ quality: { max_file_lines: 500 } }).max_file_lines).toBe(500);
    expect(resolveQuality({ quality: { exempt: [] } }).exempt).toEqual([]);
    const text = structureBudgetText(resolveQuality({ quality: { max_file_lines: 500, soft_file_lines: 200 } })).join("\n");
    expect(text).toContain("fail over 500");
    expect(text).toContain("warn at 200");
  });
});

// ── the gate against a real repository ──────────────────────────────────────

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

const bigFile = (n: number) =>
  Array.from({ length: n }, (_, i) => `export const value${i} = ${i};\n`).join("");

function repo(): { dir: string; wt: string } {
  const dir = mkdtempSync(join(tmpdir(), "pdfstructure-"));
  dirs.push(dir);
  const origin = join(dir, "origin.git");
  const wt = join(dir, "wt");
  execSync(`git init --bare ${origin}`);
  mkdirSync(join(wt, "server", "src"), { recursive: true });
  execSync("git init -b main", { cwd: wt });
  execSync("git config user.email t@t.io && git config user.name T", { cwd: wt });
  writeFileSync(join(wt, "server", "src", "app.ts"), bigFile(900));
  writeFileSync(join(wt, "server", "src", "small.ts"), "export const x = 1;\n");
  writeFileSync(join(wt, "README.md"), "# toy\n");
  execSync("git add -A && git commit -m base", { cwd: wt });
  execSync(`git remote add origin ${origin}`, { cwd: wt });
  execSync("git push -u origin main", { cwd: wt });
  execSync("git checkout -b factory/issue-1", { cwd: wt });
  return { dir, wt };
}

const gate = (wt: string, cfg: { quality?: any } = {}) =>
  runStructureGate({ cwd: wt, baseRef: "origin/main", headRef: "HEAD", cfg });

describe("runStructureGate (real git)", () => {
  test("growing an over-cap file fails; shrinking it passes the ratchet", async () => {
    const { wt } = repo();
    writeFileSync(join(wt, "server", "src", "app.ts"), bigFile(910));
    execSync("git add -A && git commit -m grow", { cwd: wt });
    const grown = await gate(wt);
    expect(grown.pass).toBe(false);
    expect(grown.failures[0].detail).toContain("server/src/app.ts");
    expect(grown.failures[0].detail).toContain("already 900");

    writeFileSync(join(wt, "server", "src", "app.ts"), bigFile(850));
    execSync("git add -A && git commit -m shrink", { cwd: wt });
    const shrunk = await gate(wt);
    expect(shrunk.pass).toBe(true);
    expect(shrunk.summary).toContain("largest server/src/app.ts 850 lines");
  });

  test("a new over-cap file fails", async () => {
    const { wt } = repo();
    writeFileSync(join(wt, "server", "src", "huge.ts"), bigFile(900));
    execSync("git add -A && git commit -m huge", { cwd: wt });
    expect((await gate(wt)).failures[0].detail).toContain("new source file");
  });

  test("a multi-MB file is counted without sh's 2 MB stdout cap", async () => {
    const { wt } = repo();
    // 900 lines x ~3 KB = ~2.7 MB: above sh's OUT_CAP, so a buffered read
    // would truncate the count (~727) and fail open.
    const line = `export const x = "${"a".repeat(3000)}";\n`;
    writeFileSync(join(wt, "server", "src", "huge-lines.ts"), line.repeat(900));
    execSync("git add -A && git commit -m huge-lines", { cwd: wt });
    const r = await gate(wt);
    expect(r.pass).toBe(false);
    expect(r.failures[0].detail).toContain("900");
    expect(r.stats.find((s) => s.path === "server/src/huge-lines.ts")?.after).toBe(900);
  });

  test("a binary file with a code extension is skipped, not counted", async () => {
    const { wt } = repo();
    const blob = Buffer.alloc(4096);
    for (let i = 0; i < blob.length; i++) blob[i] = i % 7 === 0 ? 0 : 1;
    writeFileSync(join(wt, "server", "src", "blob.ts"), blob);
    execSync("git add -A && git commit -m blob", { cwd: wt });
    const r = await gate(wt);
    expect(r.pass).toBe(true);
    expect(r.stats.find((s) => s.path === "server/src/blob.ts")?.after).toBeNull();
  });

  test("a new under-cap file passes", async () => {
    const { wt } = repo();
    writeFileSync(join(wt, "server", "src", "module.ts"), bigFile(500));
    execSync("git add -A && git commit -m module", { cwd: wt });
    const ok = await gate(wt);
    expect(ok.pass).toBe(true);
    expect(ok.stats.find((s) => s.path === "server/src/module.ts")?.action).toBe("created");
  });

  test("generated and binary files are exempt; renames keep the ratchet", async () => {
    const { wt } = repo();
    writeFileSync(join(wt, "server", "src", "api.generated.ts"), bigFile(2000));
    writeFileSync(join(wt, "server", "src", "blob.bin"), Buffer.from([0, 1, 2, 0, 3]));
    execSync("git add -A && git commit -m generated", { cwd: wt });
    expect((await gate(wt)).pass).toBe(true);

    execSync("git mv server/src/app.ts server/src/app-renamed.ts", { cwd: wt });
    execSync("git commit -m rename", { cwd: wt });
    const renamed = await gate(wt);
    expect(renamed.pass).toBe(true);
    expect(renamed.stats.find((s) => s.path === "server/src/app-renamed.ts")?.action).toBe("renamed");

    writeFileSync(join(wt, "server", "src", "app-renamed.ts"), bigFile(901));
    execSync("git add -A && git commit -m rename-grow", { cwd: wt });
    expect((await gate(wt)).pass).toBe(false);
  });

  test("a disabled gate passes everything; deleting a god file passes", async () => {
    const { wt } = repo();
    writeFileSync(join(wt, "server", "src", "app.ts"), bigFile(1000));
    execSync("git add -A && git commit -m grow", { cwd: wt });
    expect((await gate(wt, { quality: { enabled: false } })).pass).toBe(true);

    execSync("git rm server/src/app.ts", { cwd: wt });
    execSync("git commit -m delete", { cwd: wt });
    expect((await gate(wt)).pass).toBe(true);
  });

  test("machine-mode refs (origin/main...origin/branch) judge the pushed branch", async () => {
    const { wt } = repo();
    writeFileSync(join(wt, "server", "src", "app.ts"), bigFile(920));
    execSync("git add -A && git commit -m grow", { cwd: wt });
    execSync("git push -u origin factory/issue-1", { cwd: wt });
    const r = await runStructureGate({ cwd: wt, baseRef: "origin/main", headRef: "origin/factory/issue-1", cfg: {} });
    expect(r.pass).toBe(false);
    expect(r.failures[0].detail).toContain("server/src/app.ts");
  });
});
