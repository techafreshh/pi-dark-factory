import { afterEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeVerifyEvidence, runVerify } from "../src/stages/verify";
import { parseRepoConfig } from "../src/config";

const DESIGN_MD = `# Design — Toy

## Visual direction
Calm reading workspace: clear hierarchy, whitespace, one warm accent.

## Color tokens
Background #f8fafc, surface #ffffff, text #0f172a, primary #4f46e5, accent #f59e0b, destructive #dc2626, border #e2e8f0, focus #6366f1.

## Typography
UI sans: Inter, system-ui, sans-serif; reading: Georgia, serif; mono: ui-monospace. Scale 12/14/16/20/28px; weights 400/600/700.

## Layout and spacing
Spacing 4/8/12/16/24/32px; radius 8px; max width 1120px; sidebar app shell with top nav on mobile; card borders and subtle shadow.

## Components
Buttons, inputs, cards, tables use coss via shadcn; loading skeleton, empty, error, disabled states required.

## Motion
150ms ease-out transitions; prefers-reduced-motion disables transforms.

## Responsive behavior
Breakpoints sm 640px, md 768px, lg 1024px; sidebar collapses below 640px; 360px/390px mobile has no horizontal scroll.

## Do / Don't
- Do keep visible focus rings and AA contrast.
- Don't use inline styles or raw unstyled controls.
`;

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

describe("runVerify structure gate", () => {
  test("growing a god file fails verify; shrinking the same file passes the ratchet", async () => {
    dir = mkdtempSync(join(tmpdir(), "pdfstructure-"));
    const origin = join(dir, "origin.git");
    const wt = join(dir, "wt");
    const state = join(dir, "state");
    const big = (n: number) => Array.from({ length: n }, (_, i) => `export const v${i} = ${i};\n`).join("");
    execSync(`git init --bare ${origin}`);
    mkdirSync(join(wt, "server", "src"), { recursive: true });
    execSync("git init -b main", { cwd: wt });
    execSync("git config user.email t@t.io && git config user.name T", { cwd: wt });
    writeFileSync(join(wt, "server", "src", "app.ts"), big(900));
    execSync("git add -A && git commit -m base", { cwd: wt });
    execSync(`git remote add origin ${origin}`, { cwd: wt });
    execSync("git push -u origin main", { cwd: wt });
    const cfg = parseRepoConfig(
      { repo: "acme/toy", models: { default: { provider: "x", model: "y" } }, scenario: { ports: [] }, env: { mode: "host" } },
      "test"
    );
    const gh = { prHeadSha: async () => null } as any;

    execSync("git checkout -b factory/issue-1", { cwd: wt });
    writeFileSync(join(wt, "server", "src", "app.ts"), big(910));
    execSync("git add -A && git commit -m grow", { cwd: wt });
    const grown = await runVerify(cfg, gh, { stateDir: state, issue: 1, worktree: wt, pr: null });
    const failure = grown.failures.find((f) => f.gate === "structure");
    expect(failure).toBeDefined();
    expect(failure!.detail).toContain("server/src/app.ts");
    expect(failure!.detail).toContain("already 900");
    expect(grown.structure?.pass).toBe(false);

    writeFileSync(join(wt, "server", "src", "app.ts"), big(850));
    execSync("git add -A && git commit -m shrink", { cwd: wt });
    const shrunk = await runVerify(cfg, gh, { stateDir: state, issue: 1, worktree: wt, pr: null });
    expect(shrunk.failures.some((f) => f.gate === "structure")).toBe(false);
    expect(shrunk.structure?.pass).toBe(true);
    expect(shrunk.structure?.summary).toContain("largest server/src/app.ts 850 lines");
  }, 30000);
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

describe("runVerify UI contract gate", () => {
  test("a UI diff without Tailwind/ledger/components fails verify; completing the stack passes", async () => {
    dir = mkdtempSync(join(tmpdir(), "pdfuiverify-"));
    const origin = join(dir, "origin.git");
    const wt = join(dir, "wt");
    const state = join(dir, "state");
    execSync(`git init --bare ${origin}`);
    mkdirSync(join(wt, "server", "src"), { recursive: true });
    execSync("git init -b main", { cwd: wt });
    execSync("git config user.email t@t.io && git config user.name T", { cwd: wt });
    writeFileSync(join(wt, "server", "src", "app.ts"), "export const x = 1;\n");
    writeFileSync(join(wt, "package.json"), JSON.stringify({ name: "toy", dependencies: { react: "^19.0.0" } }, null, 2));
    execSync("git add -A && git commit -m base", { cwd: wt });
    execSync(`git remote add origin ${origin}`, { cwd: wt });
    execSync("git push -u origin main", { cwd: wt });
    const cfg = parseRepoConfig(
      { repo: "acme/toy", models: { default: { provider: "x", model: "y" } }, scenario: { ports: [] }, env: { mode: "host" } },
      "test"
    );
    const gh = { prHeadSha: async () => null } as any;
    execSync("git checkout -b factory/issue-1", { cwd: wt });
    mkdirSync(join(wt, "web", "src"), { recursive: true });
    writeFileSync(join(wt, "web", "src", "App.tsx"), "import { Button } from \"@/components/ui/button\";\nexport const App = () => <main><Button>Hi</Button></main>;\n");
    execSync("git add -A && git commit -m 'add ui'", { cwd: wt });
    const bad = await runVerify(cfg, gh, { stateDir: state, issue: 1, worktree: wt, pr: null });
    expect(bad.pass).toBe(false);
    expect(bad.ui?.pass).toBe(false);
    const uiFailure = bad.failures.find((f) => f.gate === "ui");
    expect(uiFailure).toBeDefined();
    expect(uiFailure!.repair).toContain("Tailwind");

    writeFileSync(
      join(wt, "package.json"),
      JSON.stringify({ name: "toy", dependencies: { react: "^19.0.0" }, devDependencies: { tailwindcss: "^4.0.0" } }, null, 2)
    );
    writeFileSync(join(wt, "components.json"), JSON.stringify({ style: "new-york" }, null, 2));
    mkdirSync(join(wt, "docs"), { recursive: true });
    writeFileSync(
      join(wt, "docs", "UI_LIBRARY.md"),
      "# UI library ledger\n## coss (chosen 2026-12-14, issue #1)\n- Why: accessible primitives for the UI\n- Installed: npx shadcn@latest add <registry-url>\n"
    );
    writeFileSync(join(wt, "DESIGN.md"), DESIGN_MD);
    writeFileSync(join(wt, "web", "src", "index.css"), '@import "tailwindcss";\n');
    execSync("git add -A && git commit -m 'add tailwind lib ledger design'", { cwd: wt });
    const good = await runVerify(cfg, gh, { stateDir: state, issue: 1, worktree: wt, pr: null });
    expect(good.failures.some((f) => f.gate === "ui")).toBe(false);
    expect(good.ui?.pass).toBe(true);
    expect(good.ui?.summary).toContain("coss");
  }, 30000);
});

function fakeBrowserBin(dir: string): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const p = join(bin, "agent-browser");
  writeFileSync(
    p,
    [
      "#!/bin/bash",
      'if [ "$1" = "screenshot" ]; then mkdir -p "$(dirname "$2")"; printf "\\x89PNG\\r\\n\\x1a\\n" > "$2"; fi',
      "exit 0",
    ].join("\n")
  );
  chmodSync(p, 0o755);
  return bin;
}

async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, fetch: () => new Response("x") });
  const p = s.port!;
  s.stop(true);
  return p;
}

describe("runVerify visual gate", () => {
  test("captures desktop + mobile shots for a UI diff and records evidence paths for review", async () => {
    dir = mkdtempSync(join(tmpdir(), "pdfvisual-"));
    const origin = join(dir, "origin.git");
    const wt = join(dir, "wt");
    const state = join(dir, "state");
    execSync(`git init --bare ${origin}`);
    mkdirSync(join(wt, "web", "src"), { recursive: true });
    execSync("git init -b main", { cwd: wt });
    execSync("git config user.email t@t.io && git config user.name T", { cwd: wt });
    writeFileSync(join(wt, "package.json"), JSON.stringify({ name: "toy", dependencies: { react: "^19.0.0" }, devDependencies: { tailwindcss: "^4.0.0" } }, null, 2));
    writeFileSync(join(wt, "components.json"), JSON.stringify({ style: "new-york" }, null, 2));
    mkdirSync(join(wt, "docs"), { recursive: true });
    writeFileSync(join(wt, "docs", "UI_LIBRARY.md"), "# UI library ledger\n## coss (issue #1)\n- Why: primitives\n");
    writeFileSync(join(wt, "DESIGN.md"), DESIGN_MD);
    writeFileSync(join(wt, "web", "src", "index.css"), '@import "tailwindcss";\n');
    execSync("git add -A && git commit -m base", { cwd: wt });
    execSync(`git remote add origin ${origin}`, { cwd: wt });
    execSync("git push -u origin main", { cwd: wt });
    execSync("git checkout -b factory/issue-1", { cwd: wt });
    writeFileSync(join(wt, "web", "src", "App.tsx"), "import { Button } from \"@/components/ui/button\";\nexport const App = () => <main><Button>hi</Button></main>;\n");
    execSync("git add -A && git commit -m 'add ui'", { cwd: wt });
    const p = await freePort();
    const p2 = await freePort();
    const rep = join(state, "repos", "toy");
    mkdirSync(rep, { recursive: true });
    writeFileSync(
      join(rep, "runtime.json"),
      JSON.stringify({
        name: "runtime",
        port: "first",
        start: "python3 -m http.server $PORT --bind 127.0.0.1 --directory $WORKTREE",
        readiness_path: "/",
        probes: [
          {
            id: "root-200",
            description: "root answers 200",
            command: "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/",
            expect: "status:200",
          },
        ],
      })
    );
    const cfg = parseRepoConfig(
      {
        repo: "acme/toy",
        models: { default: { provider: "x", model: "y" } },
        timeouts: { stage_minutes: 5, checks_minutes: 1, readiness_seconds: 20, probe_ms: 4000 },
        scenario: { ports: [p, p2], runtime: "runtime.json" },
        env: { mode: "host" },
      },
      "test"
    );
    const gh = { prHeadSha: async () => null } as any;
    const bin = fakeBrowserBin(dir);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:/usr/bin:/bin:${oldPath ?? ""}`;
    try {
      const v = await runVerify(cfg, gh, {
        stateDir: state,
        issue: 1,
        issueInfo: { title: "Build the home page", body: "## UI\n/" },
        worktree: wt,
        pr: null,
      });
      expect(v.failures.filter((f) => f.gate === "ui" || f.gate === "visual")).toEqual([]);
      expect(v.ui?.pass).toBe(true);
      expect(v.visual?.pass).toBe(true);
      expect(v.visual?.shots.length).toBe(2);
      expect(v.visual!.shots.map((s) => s.viewport).sort()).toEqual(["desktop", "mobile"]);
      expect(v.visual!.dir).toBeTruthy();
      for (const shot of v.visual!.shots) {
        expect(existsSync(join(v.visual!.dir!, shot.path))).toBe(true);
      }
    } finally {
      process.env.PATH = oldPath;
    }
  }, 60000);

  test("missing agent-browser fails the visual gate closed for UI diffs", async () => {
    dir = mkdtempSync(join(tmpdir(), "pdfvisual-"));
    const origin = join(dir, "origin.git");
    const wt = join(dir, "wt");
    const state = join(dir, "state");
    execSync(`git init --bare ${origin}`);
    mkdirSync(join(wt, "web", "src"), { recursive: true });
    execSync("git init -b main", { cwd: wt });
    execSync("git config user.email t@t.io && git config user.name T", { cwd: wt });
    writeFileSync(join(wt, "package.json"), JSON.stringify({ name: "toy", dependencies: { react: "^19.0.0" }, devDependencies: { tailwindcss: "^4.0.0" } }, null, 2));
    writeFileSync(join(wt, "components.json"), JSON.stringify({ style: "new-york" }, null, 2));
    mkdirSync(join(wt, "docs"), { recursive: true });
    writeFileSync(join(wt, "docs", "UI_LIBRARY.md"), "# UI library ledger\n## coss (issue #1)\n- Why: primitives\n");
    writeFileSync(join(wt, "DESIGN.md"), DESIGN_MD);
    writeFileSync(join(wt, "web", "src", "index.css"), '@import "tailwindcss";\n');
    execSync("git add -A && git commit -m base", { cwd: wt });
    execSync(`git remote add origin ${origin}`, { cwd: wt });
    execSync("git push -u origin main", { cwd: wt });
    execSync("git checkout -b factory/issue-1", { cwd: wt });
    writeFileSync(join(wt, "web", "src", "App.tsx"), "import { Button } from \"@/components/ui/button\";\nexport const App = () => <main><Button>hi</Button></main>;\n");
    execSync("git add -A && git commit -m 'add ui'", { cwd: wt });
    const p = await freePort();
    const p2 = await freePort();
    const rep = join(state, "repos", "toy");
    mkdirSync(rep, { recursive: true });
    writeFileSync(
      join(rep, "runtime.json"),
      JSON.stringify({
        name: "runtime",
        port: "first",
        start: "python3 -m http.server $PORT --bind 127.0.0.1 --directory $WORKTREE",
        readiness_path: "/",
        probes: [
          {
            id: "root-200",
            description: "root answers 200",
            command: "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/",
            expect: "status:200",
          },
        ],
      })
    );
    const cfg = parseRepoConfig(
      {
        repo: "acme/toy",
        models: { default: { provider: "x", model: "y" } },
        timeouts: { stage_minutes: 5, checks_minutes: 1, readiness_seconds: 20, probe_ms: 4000 },
        scenario: { ports: [p, p2], runtime: "runtime.json" },
        env: { mode: "host" },
      },
      "test"
    );
    const gh = { prHeadSha: async () => null } as any;
    const oldPath = process.env.PATH;
    process.env.PATH = "/usr/bin:/bin";
    try {
      const v = await runVerify(cfg, gh, {
        stateDir: state,
        issue: 2,
        issueInfo: { title: "Build the home page", body: "## UI\n/" },
        worktree: wt,
        pr: null,
      });
      expect(v.ui?.pass).toBe(true);
      expect(v.visual?.pass).toBe(false);
      const visualFailure = v.failures.find((f) => f.gate === "visual");
      expect(visualFailure).toBeDefined();
      expect(visualFailure!.detail).toContain("screenshot gate failed");
    } finally {
      process.env.PATH = oldPath;
    }
  }, 60000);
});
