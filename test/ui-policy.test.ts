import { afterEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_UI_POLICY,
  isUiIssue,
  isUiPath,
  resolveUiPolicy,
  runUiGate,
  uiContractLines,
  uiRouteHints,
} from "../src/ui-policy";
import { requiredSkillNames, renderRequiredSkills } from "../src/skill-policy";
import { parseRepoConfig } from "../src/config";

const cfg = (ui?: any) => parseRepoConfig({ repo: "acme/app", models: { default: { provider: "x", model: "y" } }, ui }, "t");

describe("resolveUiPolicy", () => {
  test("defaults all gates on; explicit false disables them independently", () => {
    expect(resolveUiPolicy({})).toEqual(DEFAULT_UI_POLICY);
    expect(resolveUiPolicy({ ui: { enabled: false, enforce: true } })).toEqual({
      enabled: false,
      enforce: false,
      visualGate: false,
    });
    expect(resolveUiPolicy({ ui: { enforce: false } })).toEqual({ enabled: true, enforce: false, visualGate: true });
    expect(resolveUiPolicy({ ui: { visual_gate: false } })).toEqual({ enabled: true, enforce: true, visualGate: false });
    expect(resolveUiPolicy(undefined).enabled).toBe(true);
  });
});

describe("isUiPath", () => {
  test("recognizes frontend code and styles; skips backend, tests and generated files", () => {
    for (const p of [
      "web/src/App.tsx",
      "app/(app)/library/page.tsx",
      "components/ui/Button.tsx",
      "frontend/styles.css",
      "public/index.html",
      "client/src/pages/Home.vue",
      "src/widgets/Chart.svelte",
      "pages/api/Widget.tsx",
    ])
      expect(isUiPath(p), p).toBe(true);
    for (const p of [
      "server/src/app.ts",
      "app/api/items/route.ts",
      "pages/api/users.ts",
      "src/pages/api/users.ts",
      "src/styles.test.ts",
      "web/src/App.test.tsx",
      "dist/assets/index.js",
      "node_modules/pkg/index.tsx",
      "docs/UI.md",
      "package.json",
    ])
      expect(isUiPath(p), p).toBe(false);
  });
});

describe("isUiIssue", () => {
  test("detects explicit UI sections, labels and UI vocabulary; not plain backend issues", () => {
    expect(isUiIssue({ title: "Add export endpoint", body: "## Problem\nReturn CSV." })).toBe(false);
    expect(isUiIssue({ title: "Build the library page", body: "show saved items" })).toBe(true);
    expect(isUiIssue({ title: "Roles", body: "## UI\nAdmin screen" })).toBe(true);
    expect(isUiIssue({ title: "Fix layout", body: "", labels: ["frontend"] })).toBe(true);
    expect(isUiIssue({ title: "Add API endpoint", body: "Update components/ui/Button.tsx" })).toBe(true);
  });
});

describe("uiRouteHints", () => {
  test("extracts non-API concrete routes from issue text and ignores URLs/placeholders", () => {
    const hints = uiRouteHints({
      title: "Reader page at /items/123/read",
      body: "Also see `/library`, /api/health and https://example.com/x, plus /dashboard and the template /items/:id/read.",
    });
    expect(hints).toContain("/items/123/read");
    expect(hints).toContain("/library");
    expect(hints).toContain("/dashboard");
    expect(hints).not.toContain("/items/:id/read");
    expect(hints.some((h) => h.startsWith("/api"))).toBe(false);
    expect(hints.some((h) => h.includes("example.com"))).toBe(false);
  });
});

describe("uiContractLines", () => {
  test("enabled contract requires Tailwind + library + ledger + components; disabled keeps the escape hatch", () => {
    const on = uiContractLines(cfg()).join("\n");
    expect(on).toContain("Tailwind CSS");
    expect(on).toContain("docs/UI_LIBRARY.md");
    expect(on).toContain("components.json");
    expect(on).toContain("Preline");
    const off = uiContractLines(cfg({ enabled: false })).join("\n");
    expect(off).toContain("DISABLED");
    expect(off).toContain("never install component libraries");

    const noGates = uiContractLines(cfg({ enforce: false, visual_gate: false })).join("\n");
    expect(noGates).toContain("disabled");
    expect(noGates).not.toContain("the ui gate requires");
    expect(noGates).not.toContain("visual gate captures");

    const visualOnly = uiContractLines(cfg({ enforce: false })).join("\n");
    expect(visualOnly).toContain("visual gate captures");
    expect(visualOnly).not.toContain("the ui gate requires");
  });
});

describe("requiredSkillNames / renderRequiredSkills", () => {
  test("selects skills deterministically for UI, README, scenario, PRD-gap and acceptance stages", () => {
    const uiImplement = requiredSkillNames(cfg(), { title: "Build the library page", body: "## UI\nmodal animation" }, "implement");
    expect(uiImplement).toContain("ui");
    expect(uiImplement).toContain("web-design-guidelines");
    expect(uiImplement).toContain("agent-browser");
    expect(uiImplement).toContain("transitions-dev");
    expect(requiredSkillNames(cfg(), { title: "Build the library page", body: "" }, "plan")).not.toContain("agent-browser");

    const readme = requiredSkillNames(cfg(), { title: "Write the README", body: "quickstart and presentable docs" }, "plan");
    expect(readme).toContain("create-readme");

    const repair = requiredSkillNames(cfg(), { title: "Add feature", body: "" }, "implement", { findings: "[runtime] probe failed" });
    expect(repair).toContain("scenario-harness");

    const gap = requiredSkillNames(cfg(), { title: "[prd-gap] missing page", body: "", labels: ["prd-gap"] }, "plan");
    expect(gap).toContain("prd-acceptance");

    const accept = requiredSkillNames(cfg(), { title: "walk", body: "" }, "acceptance");
    expect(accept).toContain("prd-acceptance");
    expect(accept).toContain("agent-browser");

    // ui.enabled=false suppresses the UI skills entirely
    expect(requiredSkillNames(cfg({ enabled: false }), { title: "Build the library page", body: "## UI" }, "implement")).not.toContain("ui");
  });

  test("renders full SKILL.md bodies in a required-skills block", () => {
    const block = renderRequiredSkills(cfg(), { title: "Build the library page", body: "## UI" }, "plan");
    expect(block).toContain("## REQUIRED SKILLS");
    expect(block).toContain("### SKILL: ui");
    expect(block).toContain("The UI router");
    expect(block).toContain("### SKILL: web-design-guidelines");
    expect(block).toContain("Review files for compliance");
  });
});

// ── the UI gate against a real repository ───────────────────────────────────

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function repo(seed: Record<string, string> = {}): { wt: string } {
  const dir = mkdtempSync(join(tmpdir(), "pdfui-"));
  dirs.push(dir);
  const origin = join(dir, "origin.git");
  const wt = join(dir, "wt");
  execSync(`git init --bare ${origin}`);
  mkdirSync(join(wt, "server", "src"), { recursive: true });
  execSync("git init -b main", { cwd: wt });
  execSync("git config user.email t@t.io && git config user.name T", { cwd: wt });
  writeFileSync(join(wt, "server", "src", "app.ts"), "export const x = 1;\n");
  writeFileSync(join(wt, "package.json"), JSON.stringify({ name: "toy", dependencies: { react: "^19.0.0" } }, null, 2));
  for (const [p, c] of Object.entries(seed)) {
    mkdirSync(join(wt, p, ".."), { recursive: true });
    writeFileSync(join(wt, p), c);
  }
  execSync("git add -A && git commit -m base", { cwd: wt });
  execSync(`git remote add origin ${origin}`, { cwd: wt });
  execSync("git push -u origin main", { cwd: wt });
  execSync("git checkout -b factory/issue-1", { cwd: wt });
  return { wt };
}

const gate = (wt: string, paths: string[], config = cfg()) =>
  runUiGate({ cwd: wt, headRef: "HEAD", paths, cfg: config });

describe("runUiGate (real git)", () => {
  test("a UI diff without Tailwind/library ledger/components.json fails with actionable repairs", async () => {
    const { wt } = repo();
    mkdirSync(join(wt, "web", "src"), { recursive: true });
    writeFileSync(join(wt, "web", "src", "App.tsx"), "export const App = () => <main />;\n");
    execSync("git add -A && git commit -m 'add ui'", { cwd: wt });
    const r = await gate(wt, ["web/src/App.tsx"]);
    expect(r.pass).toBe(false);
    expect(r.failures.map((f) => f.gate)).toEqual(["ui", "ui", "ui"]);
    const text = r.failures.map((f) => `${f.detail} ${f.repair}`).join("\n");
    expect(text).toContain("Tailwind");
    expect(text).toContain("docs/UI_LIBRARY.md");
    expect(text).toContain("components.json");
    expect(r.summary).toContain("3 UI contract violation");
  });

  test("Tailwind + docs/UI_LIBRARY.md + components.json passes; non-UI diffs skip; disabled gates skip", async () => {
    const { wt } = repo();
    mkdirSync(join(wt, "web", "src"), { recursive: true });
    writeFileSync(
      join(wt, "package.json"),
      JSON.stringify({ name: "toy", dependencies: { react: "^19.0.0" }, devDependencies: { tailwindcss: "^4.0.0" } }, null, 2)
    );
    writeFileSync(join(wt, "components.json"), JSON.stringify({ style: "new-york", registries: { "@beui": "https://beui.dev/r/{name}.json" } }, null, 2));
    mkdirSync(join(wt, "docs"), { recursive: true });
    writeFileSync(
      join(wt, "docs", "UI_LIBRARY.md"),
      "# UI library ledger\n## beUI (chosen 2026-12-14, issue #1)\n- Why: animated primitives needed\n- Installed: npx shadcn@latest add @beui/card\n"
    );
    writeFileSync(join(wt, "web", "src", "App.tsx"), "export const App = () => <main className=\"p-4\" />;\n");
    writeFileSync(join(wt, "web", "src", "index.css"), '@import "tailwindcss";\n');
    execSync("git add -A && git commit -m 'complete ui'", { cwd: wt });
    const paths = ["web/src/App.tsx", "package.json", "components.json", "docs/UI_LIBRARY.md", "web/src/index.css"];
    const ok = await gate(wt, paths);
    expect(ok.pass).toBe(true);
    expect(ok.tailwind).toBe(true);
    expect(ok.ledger).toBe(true);
    expect(ok.componentsJson).toBe(true);
    expect(ok.libraries).toEqual(["beUI"]);

    const backend = await gate(wt, ["server/src/app.ts"]);
    expect(backend.pass).toBe(true);
    expect(backend.summary).toContain("no frontend files");

    const disabled = await gate(wt, ["web/src/App.tsx"], cfg({ enabled: false }));
    expect(disabled.pass).toBe(true);
    expect(disabled.summary).toContain("ui.enabled=false");

    const enforceOff = await gate(wt, ["web/src/App.tsx"], cfg({ enforce: false }));
    expect(enforceOff.pass).toBe(true);
    expect(enforceOff.summary).toContain("ui.enforce=false");
  });

  test("a bare tailwindcss word or an unlabelled 'why' does not satisfy the contract", async () => {
    const { wt } = repo();
    mkdirSync(join(wt, "web", "src"), { recursive: true });
    writeFileSync(join(wt, "package.json"), JSON.stringify({ name: "toy", dependencies: { react: "^19.0.0" } }, null, 2));
    writeFileSync(join(wt, "components.json"), JSON.stringify({ style: "new-york" }, null, 2));
    mkdirSync(join(wt, "docs"), { recursive: true });
    writeFileSync(join(wt, "docs", "UI_LIBRARY.md"), "# UI library ledger\n## beUI\nWe chose it because why not.\n");
    writeFileSync(join(wt, "web", "src", "index.css"), "/* not tailwindcss */\n");
    writeFileSync(join(wt, "web", "src", "App.tsx"), "export const App = () => <main />;\n");
    execSync("git add -A && git commit -m 'fake setup'", { cwd: wt });
    const r = await gate(wt, ["web/src/App.tsx", "package.json", "components.json", "docs/UI_LIBRARY.md", "web/src/index.css"]);
    expect(r.pass).toBe(false);
    expect(r.tailwind).toBe(false);
    expect(r.ledger).toBe(false);
    expect(r.failures.map((f) => f.detail).join("\n")).toContain("Tailwind");
  });

  test("a tailwindcss comment in postcss.config.js does not satisfy Tailwind", async () => {
    const { wt } = repo();
    mkdirSync(join(wt, "web", "src"), { recursive: true });
    writeFileSync(join(wt, "package.json"), JSON.stringify({ name: "toy", dependencies: { react: "^19.0.0" } }, null, 2));
    writeFileSync(join(wt, "components.json"), JSON.stringify({ style: "new-york" }, null, 2));
    mkdirSync(join(wt, "docs"), { recursive: true });
    writeFileSync(join(wt, "docs", "UI_LIBRARY.md"), "# UI library ledger\n## beUI\n- Why: animated primitives\n");
    writeFileSync(join(wt, "web", "src", "App.tsx"), "export const App = () => <main />;\n");
    writeFileSync(join(wt, "postcss.config.js"), "/* not really tailwindcss */\nmodule.exports = {};\n");
    execSync("git add -A && git commit -m 'config comment'", { cwd: wt });
    const r = await gate(wt, ["web/src/App.tsx", "package.json", "components.json", "docs/UI_LIBRARY.md", "postcss.config.js"]);
    expect(r.pass).toBe(false);
    expect(r.tailwind).toBe(false);
    expect(r.ledger).toBe(true);
  });

  test("plain-Tailwind non-React repo needs Tailwind directives + Preline ledger, not components.json", async () => {
    const { wt } = repo();
    writeFileSync(join(wt, "package.json"), JSON.stringify({ name: "toy" }, null, 2));
    mkdirSync(join(wt, "public"), { recursive: true });
    writeFileSync(join(wt, "public", "index.html"), '<link rel="stylesheet" href="/styles.css"><main class="p-4">Hi</main>');
    writeFileSync(join(wt, "public", "styles.css"), '@import "tailwindcss";\n');
    mkdirSync(join(wt, "docs"), { recursive: true });
    writeFileSync(
      join(wt, "docs", "UI_LIBRARY.md"),
      "# UI library ledger\n## Preline (chosen 2026-12-14, issue #1)\n- Why: plain Tailwind static site\n- Installed: copied free component markup\n"
    );
    execSync("git add -A && git commit -m 'static ui'", { cwd: wt });
    const r = await gate(wt, ["public/index.html", "public/styles.css", "package.json", "docs/UI_LIBRARY.md"]);
    expect(r.pass).toBe(true);
    expect(r.libraries).toEqual(["Preline"]);
  });

  test("machine refs (base...origin/branch) are judged from git, not the worktree", async () => {
    const { wt } = repo();
    mkdirSync(join(wt, "web", "src"), { recursive: true });
    writeFileSync(join(wt, "web", "src", "App.tsx"), "export const App = () => <main />;\n");
    execSync("git add -A && git commit -m 'add ui'", { cwd: wt });
    execSync("git checkout main", { cwd: wt });
    const r = await runUiGate({
      cwd: wt,
      headRef: "origin/factory/issue-1",
      paths: ["web/src/App.tsx"],
      cfg: cfg(),
    });
    expect(r.pass).toBe(false);
  });
});
