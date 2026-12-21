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
      "views/home.ejs",
      "src/dashboard/links/list.ejs",
      "src/dashboard/links/view-model.ts",
      "src/dashboard/styles/app.css",
      "public/js/create-link.js",
      "templates/landing.hbs",
    ])
      expect(isUiPath(p), p).toBe(true);
    for (const p of [
      "server/src/app.ts",
      "app/api/items/route.ts",
      "pages/api/users.ts",
      "src/pages/api/users.ts",
      "src/views/render.ts",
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

const DESIGN_MD = `# Design — Toy product

## Visual direction
Warm, calm workspace for focused reading; principles: clear hierarchy, generous whitespace, one playful accent.

## Color tokens
- Background: #f8fafc
- Surface: #ffffff
- Text: #0f172a
- Primary: #4f46e5
- Accent: #f59e0b
- Destructive: #dc2626
- Border: #e2e8f0

## Typography
UI sans: Inter, system-ui, sans-serif; reading: Georgia, serif; mono: ui-monospace. Scale 12/14/16/20/28px, weights 400/600/700.

## Layout and spacing
Spacing scale 4/8/12/16/24/32px; radius 8px; max width 1120px; app shell with left sidebar navigation; cards use subtle border and shadow.

## Components
Buttons, inputs, cards and tables use coss via the shadcn registry; loading skeleton, empty, error and disabled states required. See docs/UI_LIBRARY.md.

## Motion
150ms ease-out transitions for hover/press; prefers-reduced-motion disables transforms.

## Responsive behavior
Breakpoints sm 640px, md 768px, lg 1024px; below 640px the sidebar collapses into a top nav; 360px/390px mobile has no horizontal scroll.

## Do / Don't
- Do keep visible focus rings and AA contrast.
- Don't use inline styles or raw unstyled controls.
`;

describe("uiContractLines", () => {
  test("enabled contract requires Tailwind + library + ledger + components + DESIGN.md; disabled keeps the escape hatch", () => {
    const on = uiContractLines(cfg()).join("\n");
    expect(on).toContain("Tailwind CSS");
    expect(on).toContain("docs/UI_LIBRARY.md");
    expect(on).toContain("components.json");
    expect(on).toContain("Preline");
    expect(on).toContain("npx shadcn@latest add @coss/<name>");
    expect(on).toContain("section-shaped pages");
    expect(on).toContain("DESIGN.md");
    expect(on).toContain("@ui-sdk");
    expect(on).toContain("React 19+");
    expect(on).toContain("PRD-derived");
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
    expect(block).toContain("DESIGN.md");
    expect(block).toContain("@ui-sdk");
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
  test("a UI diff without Tailwind/library ledger/components.json/DESIGN.md fails with actionable repairs", async () => {
    const { wt } = repo();
    mkdirSync(join(wt, "web", "src"), { recursive: true });
    writeFileSync(join(wt, "web", "src", "App.tsx"), "import { Button } from \"@/components/ui/button\";\nexport const App = () => <main><Button>Hi</Button></main>;\n");
    execSync("git add -A && git commit -m 'add ui'", { cwd: wt });
    const r = await gate(wt, ["web/src/App.tsx"]);
    expect(r.pass).toBe(false);
    expect(r.failures.map((f) => f.gate)).toEqual(["ui", "ui", "ui", "ui"]);
    const text = r.failures.map((f) => `${f.detail} ${f.repair}`).join("\n");
    expect(text).toContain("Tailwind");
    expect(text).toContain("docs/UI_LIBRARY.md");
    expect(text).toContain("components.json");
    expect(text).toContain("DESIGN.md");
    expect(r.summary).toContain("4 UI contract violation");
  });

  test("Tailwind + docs/UI_LIBRARY.md + components.json + DESIGN.md passes; non-UI diffs skip; disabled gates skip", async () => {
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
    writeFileSync(join(wt, "DESIGN.md"), DESIGN_MD);
    writeFileSync(join(wt, "web", "src", "App.tsx"), "import { Button } from \"@/components/ui/button\";\nexport const App = () => <main className=\"p-4\"><Button>Hi</Button></main>;\n");
    writeFileSync(join(wt, "web", "src", "index.css"), '@import "tailwindcss";\n');
    execSync("git add -A && git commit -m 'complete ui'", { cwd: wt });
    const paths = ["web/src/App.tsx", "package.json", "components.json", "docs/UI_LIBRARY.md", "DESIGN.md", "web/src/index.css"];
    const ok = await gate(wt, paths);
    expect(ok.pass).toBe(true);
    expect(ok.tailwind).toBe(true);
    expect(ok.ledger).toBe(true);
    expect(ok.componentsJson).toBe(true);
    expect(ok.design).toBe(true);
    expect(ok.designIssues).toEqual([]);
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

  test("repo-root DESIGN.md is required, must be complete, and rejects placeholders", async () => {
    const { wt } = repo();
    mkdirSync(join(wt, "web", "src"), { recursive: true });
    writeFileSync(
      join(wt, "package.json"),
      JSON.stringify({ name: "toy", dependencies: { react: "^19.0.0" }, devDependencies: { tailwindcss: "^4.0.0" } }, null, 2)
    );
    writeFileSync(join(wt, "components.json"), JSON.stringify({ style: "new-york" }, null, 2));
    mkdirSync(join(wt, "docs"), { recursive: true });
    writeFileSync(join(wt, "docs", "UI_LIBRARY.md"), "# UI library ledger\n## coss (issue #1)\n- Why: primitives\n");
    writeFileSync(join(wt, "web", "src", "App.tsx"), "import { Button } from \"@/components/ui/button\";\nexport const App = () => <main className=\"p-4\"><Button>Hi</Button></main>;\n");
    writeFileSync(join(wt, "web", "src", "index.css"), '@import "tailwindcss";\n');
    execSync("git add -A && git commit -m 'ui without design'", { cwd: wt });
    const paths = ["web/src/App.tsx", "DESIGN.md"];

    const missing = await gate(wt, paths);
    expect(missing.pass).toBe(false);
    expect(missing.design).toBe(false);
    expect(missing.failures.some((f) => f.detail.includes("DESIGN.md"))).toBe(true);

    writeFileSync(join(wt, "DESIGN.md"), "# Design — TODO\n\n" + DESIGN_MD.slice(DESIGN_MD.indexOf("## Visual direction")).replace(/#[0-9a-f]{6}/g, "#000000"));
    execSync("git add -A && git commit -m 'placeholder design'", { cwd: wt });
    const placeholder = await gate(wt, paths);
    expect(placeholder.pass).toBe(false);
    expect(placeholder.design).toBe(false);

    writeFileSync(join(wt, "DESIGN.md"), DESIGN_MD.replace("## Motion\n150ms ease-out transitions for hover/press; prefers-reduced-motion disables transforms.\n", ""));
    execSync("git add -A && git commit -m 'incomplete design'", { cwd: wt });
    const incomplete = await gate(wt, paths);
    expect(incomplete.pass).toBe(false);
    expect(incomplete.designIssues.join("\n")).toContain("Motion");

    writeFileSync(join(wt, "DESIGN.md"), DESIGN_MD);
    execSync("git add -A && git commit -m 'complete design'", { cwd: wt });
    const ok = await gate(wt, paths);
    expect(ok.pass).toBe(true);
    expect(ok.design).toBe(true);
  });

  test("@ui-sdk is an additive behavior layer: exact pins + ledger record required; never satisfies the styled-library ledger", async () => {
    const { wt } = repo();
    mkdirSync(join(wt, "web", "src"), { recursive: true });
    const manifest = (ver: string, react = "^19.0.0") =>
      JSON.stringify(
        { name: "toy", dependencies: { react, "@ui-sdk/core": ver, "@ui-sdk/react": ver }, devDependencies: { tailwindcss: "^4.0.0" } },
        null,
        2
      );
    writeFileSync(join(wt, "package.json"), manifest("0.1.0"));
    writeFileSync(join(wt, "components.json"), JSON.stringify({ style: "new-york" }, null, 2));
    mkdirSync(join(wt, "docs"), { recursive: true });
    writeFileSync(
      join(wt, "docs", "UI_LIBRARY.md"),
      "# UI library ledger\n## coss (issue #1)\n- Why: primitives\n"
    );
    writeFileSync(join(wt, "DESIGN.md"), DESIGN_MD);
    writeFileSync(join(wt, "web", "src", "App.tsx"), "import { Button } from \"@/components/ui/button\";\nexport const App = () => <main className=\"p-4\"><Button>Hi</Button></main>;\n");
    writeFileSync(join(wt, "web", "src", "index.css"), '@import "tailwindcss";\n');
    execSync("git add -A && git commit -m 'ui-sdk without ledger'", { cwd: wt });
    const paths = ["web/src/App.tsx", "package.json", "docs/UI_LIBRARY.md", "DESIGN.md", "components.json"];

    const noRecord = await gate(wt, paths);
    expect(noRecord.pass).toBe(false);
    expect(noRecord.behaviorLibraries).toEqual(["@ui-sdk"]);
    expect(noRecord.failures.some((f) => f.detail.includes("@ui-sdk") && f.detail.includes("UI_LIBRARY"))).toBe(true);

    // an example inside a fenced block is documentation, not a ledger record
    writeFileSync(
      join(wt, "docs", "UI_LIBRARY.md"),
      "# UI library ledger\n## coss (issue #1)\n- Why: primitives\n```markdown\n## @ui-sdk (behavior layer, example)\n- Why: example only\n```\n"
    );
    execSync("git add -A && git commit -m 'fenced example'", { cwd: wt });
    const fenced = await gate(wt, paths);
    expect(fenced.pass).toBe(false);
    expect(fenced.failures.some((f) => f.detail.includes("@ui-sdk") && f.detail.includes("UI_LIBRARY"))).toBe(true);

    writeFileSync(
      join(wt, "docs", "UI_LIBRARY.md"),
      "# UI library ledger\n## coss (issue #1)\n- Why: primitives\n## @ui-sdk (behavior layer, chosen 2026-12-14, issue #1)\n- Why: custom icon picker needs popup/roving focus\n- Installed: bun add --exact @ui-sdk/core@0.1.0 @ui-sdk/react@0.1.0\n"
    );
    execSync("git add -A && git commit -m 'ledger record'", { cwd: wt });
    const ok = await gate(wt, paths);
    expect(ok.pass).toBe(true);
    expect(ok.behaviorLibraries).toEqual(["@ui-sdk"]);
    expect(ok.libraries).toEqual(["coss"]);
    expect(ok.summary).toContain("@ui-sdk");

    writeFileSync(join(wt, "package.json"), manifest("^0.1.0"));
    execSync("git add -A && git commit -m 'ranged ui-sdk'", { cwd: wt });
    const unpinned = await gate(wt, paths);
    expect(unpinned.pass).toBe(false);
    expect(unpinned.failures.some((f) => f.detail.includes("exact"))).toBe(true);

    // @ui-sdk is React 19+ only — the gate enforces what the docs/skill say
    writeFileSync(join(wt, "package.json"), manifest("0.1.0", "18.3.1"));
    execSync("git add -A && git commit -m 'react 18 with ui-sdk'", { cwd: wt });
    const oldReact = await gate(wt, paths);
    expect(oldReact.pass).toBe(false);
    expect(oldReact.failures.some((f) => f.detail.includes("React 19+") && f.detail.includes("18.3.1"))).toBe(true);

    // @ui-sdk alone never satisfies the approved styled-library ledger
    writeFileSync(join(wt, "package.json"), manifest("0.1.0"));
    writeFileSync(
      join(wt, "docs", "UI_LIBRARY.md"),
      "# UI library ledger\n## @ui-sdk (behavior layer, issue #1)\n- Why: custom widget behavior\n"
    );
    execSync("git add -A && git commit -m 'ui-sdk only ledger'", { cwd: wt });
    const onlyBehavior = await gate(wt, paths);
    expect(onlyBehavior.pass).toBe(false);
    expect(onlyBehavior.ledger).toBe(false);
    expect(onlyBehavior.libraries).toEqual([]);
  });

  test("a bare tailwindcss word or an unlabelled 'why' does not satisfy the contract", async () => {
    const { wt } = repo();
    mkdirSync(join(wt, "web", "src"), { recursive: true });
    writeFileSync(join(wt, "package.json"), JSON.stringify({ name: "toy", dependencies: { react: "^19.0.0" } }, null, 2));
    writeFileSync(join(wt, "components.json"), JSON.stringify({ style: "new-york" }, null, 2));
    mkdirSync(join(wt, "docs"), { recursive: true });
    writeFileSync(join(wt, "docs", "UI_LIBRARY.md"), "# UI library ledger\n## beUI\nWe chose it because why not.\n");
    writeFileSync(join(wt, "web", "src", "index.css"), "/* not tailwindcss */\n");
    writeFileSync(join(wt, "web", "src", "App.tsx"), "import { Button } from \"@/components/ui/button\";\nexport const App = () => <main><Button>Hi</Button></main>;\n");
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
    writeFileSync(join(wt, "web", "src", "App.tsx"), "import { Button } from \"@/components/ui/button\";\nexport const App = () => <main><Button>Hi</Button></main>;\n");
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
    writeFileSync(
      join(wt, "public", "index.html"),
      '<link rel="stylesheet" href="/styles.css"><main class="p-4">Hi</main><div class="hs-dropdown"><button class="hs-dropdown-toggle">Menu</button></div>'
    );
    writeFileSync(join(wt, "public", "styles.css"), '@import "tailwindcss";\n');
    mkdirSync(join(wt, "docs"), { recursive: true });
    writeFileSync(
      join(wt, "docs", "UI_LIBRARY.md"),
      "# UI library ledger\n## Preline (chosen 2026-12-14, issue #1)\n- Why: plain Tailwind static site\n- Installed: copied free component markup\n"
    );
    writeFileSync(join(wt, "DESIGN.md"), DESIGN_MD);
    execSync("git add -A && git commit -m 'static ui'", { cwd: wt });
    const r = await gate(wt, ["public/index.html", "public/styles.css", "package.json", "docs/UI_LIBRARY.md", "DESIGN.md"]);
    expect(r.pass).toBe(true);
    expect(r.design).toBe(true);
    expect(r.libraries).toEqual(["Preline"]);
  });

  test("EJS repo: template changes trigger the gate; Preline claimed without usage or with hand-rolled component CSS fails", async () => {
    const { wt } = repo();
    writeFileSync(join(wt, "package.json"), JSON.stringify({ name: "toy" }, null, 2));
    mkdirSync(join(wt, "src", "dashboard", "styles"), { recursive: true });
    mkdirSync(join(wt, "views"), { recursive: true });
    mkdirSync(join(wt, "docs"), { recursive: true });
    writeFileSync(join(wt, "docs", "UI_LIBRARY.md"), "# UI library ledger\n## Preline (chosen 2026-12-14, issue #1)\n- Why: plain Tailwind EJS app\n- Installed: preline\n");
    writeFileSync(join(wt, "DESIGN.md"), DESIGN_MD);
    writeFileSync(join(wt, "src", "dashboard", "styles", "app.css"), '@import "tailwindcss";\n@import "preline/variants.css";\n@layer components {\n  .btn { color: red; }\n  .card { border: 1px solid; }\n}\n');
    writeFileSync(join(wt, "views", "dashboard.ejs"), '<main><button class="btn">Save</button></main>');
    execSync("git add -A && git commit -m 'ejs ui'", { cwd: wt });
    const paths = ["views/dashboard.ejs", "src/dashboard/styles/app.css", "package.json", "docs/UI_LIBRARY.md", "DESIGN.md"];
    const bad = await gate(wt, paths);
    expect(bad.pass).toBe(false);
    const detail = bad.failures.map((f) => f.detail).join("\n");
    expect(detail).toContain("no Preline component markup");
    expect(detail).toContain("hand-rolled component primitives");

    // real Preline markup + token-only CSS passes
    writeFileSync(
      join(wt, "views", "dashboard.ejs"),
      '<main><div class="hs-dropdown"><button class="hs-dropdown-toggle">Menu</button></div></main>'
    );
    writeFileSync(join(wt, "src", "dashboard", "styles", "app.css"), '@import "tailwindcss";\n@import "preline/variants.css";\n');
    execSync("git add -A && git commit -m 'use preline markup'", { cwd: wt });
    const ok = await gate(wt, paths);
    expect(ok.pass).toBe(true);
  });

  test("React/Next UI change without any approved component import fails", async () => {
    const { wt } = repo();
    mkdirSync(join(wt, "web", "src"), { recursive: true });
    writeFileSync(
      join(wt, "package.json"),
      JSON.stringify({ name: "toy", dependencies: { react: "^19.0.0" }, devDependencies: { tailwindcss: "^4.0.0" } }, null, 2)
    );
    writeFileSync(join(wt, "components.json"), JSON.stringify({ style: "new-york" }, null, 2));
    mkdirSync(join(wt, "docs"), { recursive: true });
    writeFileSync(join(wt, "docs", "UI_LIBRARY.md"), "# UI library ledger\n## coss (issue #1)\n- Why: primitives\n");
    writeFileSync(join(wt, "DESIGN.md"), DESIGN_MD);
    writeFileSync(join(wt, "web", "src", "index.css"), '@import "tailwindcss";\n');
    writeFileSync(join(wt, "web", "src", "App.tsx"), "export const App = () => <main className=\"p-4\">hand rolled</main>;\n");
    execSync("git add -A && git commit -m 'react without library'", { cwd: wt });
    const r = await gate(wt, ["web/src/App.tsx", "package.json", "components.json", "docs/UI_LIBRARY.md", "DESIGN.md", "web/src/index.css"]);
    expect(r.pass).toBe(false);
    expect(r.failures.some((f) => f.detail.includes("none imports an approved library component"))).toBe(true);
  });

  test("approved-library usage requires components/ui or registry imports — local imports, @ui-sdk-only and dead components/ui files fail", async () => {
    const writeBase = (wt: string) => {
      mkdirSync(join(wt, "web", "src"), { recursive: true });
      writeFileSync(
        join(wt, "package.json"),
        JSON.stringify({ name: "toy", dependencies: { react: "^19.0.0" }, devDependencies: { tailwindcss: "^4.0.0" } }, null, 2)
      );
      writeFileSync(join(wt, "components.json"), JSON.stringify({ style: "new-york" }, null, 2));
      mkdirSync(join(wt, "docs"), { recursive: true });
      writeFileSync(join(wt, "docs", "UI_LIBRARY.md"), "# UI library ledger\n## coss (issue #1)\n- Why: primitives\n");
      writeFileSync(join(wt, "DESIGN.md"), DESIGN_MD);
      writeFileSync(join(wt, "web", "src", "index.css"), '@import "tailwindcss";\n');
    };
    const paths = ["web/src/App.tsx", "package.json", "components.json", "docs/UI_LIBRARY.md", "DESIGN.md", "web/src/index.css"];

    // hand-rolled local component import does not satisfy library usage
    {
      const { wt } = repo();
      writeBase(wt);
      writeFileSync(join(wt, "web", "src", "App.tsx"), 'import { Header } from "./components/Header";\nexport const App = () => <Header />;\n');
      execSync("git add -A && git commit -m 'local component'", { cwd: wt });
      const r = await gate(wt, paths);
      expect(r.pass).toBe(false);
      expect(r.failures.some((f) => f.detail.includes("none imports an approved library component"))).toBe(true);
    }

    // @ui-sdk is a behavior layer only — never styled-library evidence
    {
      const { wt } = repo();
      writeBase(wt);
      writeFileSync(join(wt, "web", "src", "App.tsx"), 'import { Popover } from "@ui-sdk/react";\nexport const App = () => <main><Popover /></main>;\n');
      execSync("git add -A && git commit -m 'ui-sdk only'", { cwd: wt });
      const r = await gate(wt, paths);
      expect(r.pass).toBe(false);
      expect(r.failures.some((f) => f.detail.includes("none imports an approved library component"))).toBe(true);
    }

    // a dead components/ui file cannot rescue a hand-rolled screen
    {
      const { wt } = repo();
      writeBase(wt);
      mkdirSync(join(wt, "web", "components", "ui"), { recursive: true });
      writeFileSync(join(wt, "web", "components", "ui", "dead.tsx"), "export const Dead = () => null;\n");
      writeFileSync(join(wt, "web", "src", "App.tsx"), 'import { Header } from "./components/Header";\nexport const App = () => <Header />;\n');
      execSync("git add -A && git commit -m 'dead ui file'", { cwd: wt });
      const r = await gate(wt, [...paths, "web/components/ui/dead.tsx"]);
      expect(r.pass).toBe(false);
      expect(r.failures.some((f) => f.detail.includes("none imports an approved library component"))).toBe(true);
    }

    // maintaining a vendored primitive alone needs no screen import
    {
      const { wt } = repo();
      writeBase(wt);
      mkdirSync(join(wt, "web", "components", "ui"), { recursive: true });
      writeFileSync(join(wt, "web", "components", "ui", "button.tsx"), "export const Button = () => <button />;\n");
      execSync("git add -A && git commit -m 'primitive maintenance'", { cwd: wt });
      const r = await gate(wt, [...paths.filter((p) => p !== "web/src/App.tsx"), "web/components/ui/button.tsx"]);
      expect(r.pass).toBe(true);
    }
  });

  test("machine refs (base...origin/branch) are judged from git, not the worktree", async () => {
    const { wt } = repo();
    mkdirSync(join(wt, "web", "src"), { recursive: true });
    writeFileSync(join(wt, "web", "src", "App.tsx"), "import { Button } from \"@/components/ui/button\";\nexport const App = () => <main><Button>Hi</Button></main>;\n");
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
