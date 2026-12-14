import { sh } from "./sh";
import type { RepoConfig } from "./types";

/**
 * The deterministic UI policy and gate (docs/ui-quality.md).
 *
 * The behavioral gates prove the product works; this layer proves the
 * frontend was built as a real UI rather than hand-rolled slop:
 *
 *   - the `ui` and `web-design-guidelines` skills are inlined into prompts;
 *   - any diff touching frontend files must have Tailwind + an approved UI
 *     library ledger (`docs/UI_LIBRARY.md`), plus `components.json` for
 *     React/Next;
 *   - verify captures real desktop + mobile screenshots and review must
 *     inspect them (`VISUAL: PASS`).
 */

export interface ResolvedUiPolicy {
  enabled: boolean;
  enforce: boolean;
  visualGate: boolean;
}

export const DEFAULT_UI_POLICY: ResolvedUiPolicy = {
  enabled: true,
  enforce: true,
  visualGate: true,
};

export function resolveUiPolicy(cfg: Pick<RepoConfig, "ui"> | undefined | null): ResolvedUiPolicy {
  const ui = cfg?.ui ?? {};
  const enabled = ui.enabled ?? DEFAULT_UI_POLICY.enabled;
  return {
    enabled,
    enforce: enabled && (ui.enforce ?? DEFAULT_UI_POLICY.enforce),
    visualGate: enabled && (ui.visual_gate ?? DEFAULT_UI_POLICY.visualGate),
  };
}

const UI_EXT_RE = /\.(tsx|jsx|vue|svelte|astro|html?|css|scss|less|sass)$/i;
const UI_DIR_RE = /(^|\/)(web|frontend|front-end|client|ui|components|pages|screens|views)\//i;
const UI_CODE_RE = /\.(ts|tsx|js|jsx|mjs|cjs|vue|svelte|astro|html?|css|scss|less|sass|php|rb|py)$/i;
const EXEMPT_UI_RE =
  /(^|\/)(node_modules|dist|build|out|coverage|vendor|third_party|third-party|__generated__|generated|gen|fixtures?|__fixtures__|testdata)\//i;
const TEST_PATH_RE = /(^|\/)(__tests__|tests?|specs?)\/|\.(test|spec)\.[^/]+$/i;
/** Next.js Pages/App Router API endpoints are backend code even though they
 *  live under a UI-looking directory (`pages/api/**`, `app/api/**`). A
 *  component file there (.tsx/.jsx) is still UI. */
const API_ROUTE_RE = /(^|\/)(pages|app)\/api\/.+\.(ts|js|mjs|cjs)$/i;

/** A changed path that is product UI code/markup (not tests, generated data
 *  or backend-only TS). Language-agnostic enough for the factory lanes. */
export function isUiPath(path: string): boolean {
  const p = path.replace(/^\.\//, "");
  if (EXEMPT_UI_RE.test(p) || TEST_PATH_RE.test(p)) return false;
  if (API_ROUTE_RE.test(p)) return false;
  if (UI_EXT_RE.test(p)) return true;
  return UI_DIR_RE.test(p) && UI_CODE_RE.test(p);
}

/** Issues that need the UI contract and UI skills. Conservative on prose:
 *  `## UI` sections, UI labels and explicit UI vocabulary trigger it; a
 *  backend issue that merely says "form" or "table" does not. */
export function isUiIssue(issue: { title: string; body?: string; labels?: string[] }): boolean {
  const labels = (issue.labels ?? []).map((l) => l.toLowerCase());
  if (labels.some((l) => /\b(ui|ux|frontend|front-end|design)\b/.test(l) || l === "ui" || l === "frontend")) return true;
  const body = issue.body ?? "";
  if (/^\s*##\s+(UI|Design|Frontend|Screens?|Layout)\b/im.test(body)) return true;
  const text = `${issue.title}\n${body}`.slice(0, 30_000);
  if (
    /\b(ui|ux|frontend|front-end|web app|web shell|web interface|web ui|page|screen|component|layout|styling|css|tailwind|design system|redesign|responsive|mobile layout|dark mode|theme toggle|modal|dialog|dropdown|command palette|navigation|navbar|sidebar|landing page|dashboard|empty state|skeleton|accessibility|a11y)\b/i.test(
      text
    )
  )
    return true;
  if (/(?:^|[\s`(])(?:web|frontend|client|components|pages|screens)\/[\w./()\[\]-]+\.(?:tsx|jsx|vue|svelte|astro|css|scss|html?)\b/i.test(text)) return true;
  return /\.(tsx|jsx|vue|svelte)\b/i.test(text);
}

/** Shared prompt contract — the same rules the deterministic gate enforces. */
export function uiContractLines(cfg: Pick<RepoConfig, "ui">): string[] {
  const policy = resolveUiPolicy(cfg);
  if (!policy.enabled) {
    return [
      "- UI libraries are DISABLED for this repo (config ui.enabled=false): build frontend from scratch with the stack this repo already has; never install component libraries or registry blocks.",
    ];
  }
  const enforcement = [
    policy.enforce ? "the ui gate requires Tailwind + the approved-library ledger (+ components.json for React/Next)" : "",
    policy.visualGate ? "the visual gate captures desktop + 390×844 screenshots for review" : "",
  ].filter(Boolean);
  return [
    "- Web frontends use Tailwind CSS + an approved library from the `ui` skill: React/Next → the shadcn family (coss primitives, efferd blocks, beUI motion; `components.json` registries); plain Tailwind → Preline. Never hand-roll page CSS or inline-style pages when this stack exists.",
    "- A web project's walking skeleton or an early design-foundation issue installs Tailwind + the approved library, creates `components.json` (React/Next) and `docs/UI_LIBRARY.md` (the pick + why + installed components), and establishes tokens, typography (clean sans for UI, serif for reading where appropriate), an app shell/navigation/IA, responsive 360px layout, and loading/empty/error/disabled states.",
    "- One component, one library source; never vendor paid/Pro blocks or add MCP servers. Screens/components live in feature modules — never pile every screen into one page or one `App.tsx`.",
    ...(enforcement.length > 0
      ? [`- verify enforces this on UI diffs: ${enforcement.join("; and ")}.`]
      : ["- The UI enforcement and visual gates are disabled for this repo (ui.enforce=false, ui.visual_gate=false)."]),
  ];
}

export interface UiGateFailure {
  gate: "ui";
  detail: string;
  repair?: string;
}

export interface UiGateResult {
  pass: boolean;
  failures: UiGateFailure[];
  files: string[];
  summary: string;
  tailwind: boolean;
  ledger: boolean;
  componentsJson: boolean;
  libraries: string[];
  manifests: string[];
}

export interface UiGateOpts {
  /** host/compose: the issue worktree. machine modes: the source checkout. */
  cwd: string;
  /** host/compose: HEAD. machine modes: origin/factory/issue-<n>. */
  headRef: string;
  /** changed paths from the changed gate (the same list verify already has). */
  paths: string[];
  cfg: Pick<RepoConfig, "ui">;
}

const APPROVED_LIBS: { re: RegExp; name: string }[] = [
  { re: /\bcoss\b/i, name: "coss" },
  { re: /\befferd\b/i, name: "efferd" },
  { re: /\bbeui\b/i, name: "beUI" },
  { re: /\bpreline\b/i, name: "Preline" },
];

/** A real Tailwind signal, never a bare word: a v4 import, a v3 directive,
 *  or the @tailwindcss plugin package. A comment saying "not tailwindcss"
 *  must not satisfy the gate. */
const TAILWIND_DIRECTIVE_RE = /@import\s+["']tailwindcss(?:\/[^"']*)?["']|@tailwind\s+(?:base|components|utilities)|@tailwindcss\//i;
const TAILWIND_CONFIG_RE = /(^|\/)(tailwind|postcss)\.config\.(js|cjs|mjs|ts)$/i;
const LEDGER_WHY_RE = /^\s*[-*]?\s*Why\s*:/im;

/** UI route paths named in an issue (e.g. `/library`, `/items/:id/read`) —
 *  used as extra screenshot hints for the visual gate. `/api/...` is
 *  excluded; trailing prose punctuation is stripped. */
export function uiRouteHints(issue: { title?: string; body?: string } | undefined): string[] {
  if (!issue) return [];
  const text = `${issue.title ?? ""}\n${issue.body ?? ""}`;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(/(?:^|[\s`("'=])(\/(?!api(?:\/|$|[\s`"'):]))[A-Za-z0-9_\-/:\[\]]*)/g)) {
    const path = m[1].replace(/[.,;:!?)\]]+$/, "");
    if (path.length < 2 || seen.has(path) || path.startsWith("//")) continue;
    if (/[:\[\]]/.test(path)) continue; // template placeholder, not a concrete route
    seen.add(path);
    out.push(path);
    if (out.length >= 6) break;
  }
  return out;
}

async function showAtRef(cwd: string, ref: string, path: string): Promise<string | null> {
  const r = await sh(["git", "-C", cwd, "show", `${ref}:${path}`], { timeoutMs: 20_000 });
  return r.code === 0 ? r.stdout : null;
}

function manifestPathsFor(paths: string[]): string[] {
  const candidates = new Set<string>(["package.json"]);
  for (const root of ["web", "frontend", "client", "ui", "apps/web", "apps/frontend"]) {
    candidates.add(`${root}/package.json`);
  }
  for (const p of paths) if (/(^|\/)package\.json$/.test(p)) candidates.add(p);
  return [...candidates];
}

function dependencyKeys(manifestText: string): string[] {
  try {
    const raw = JSON.parse(manifestText);
    const keys: string[] = [];
    for (const block of [raw?.dependencies, raw?.devDependencies, raw?.peerDependencies]) {
      if (block && typeof block === "object" && !Array.isArray(block)) keys.push(...Object.keys(block));
    }
    return keys;
  } catch {
    return [];
  }
}

/**
 * The deterministic UI gate. Pure policy + git ref reads: like the structure
 * gate it judges the pushed branch (base...head), never the worktree, and
 * throws only on unexpected git failures (verify turns that into a fail-closed
 * finding).
 */
export async function runUiGate(opts: UiGateOpts): Promise<UiGateResult> {
  const policy = resolveUiPolicy(opts.cfg);
  const uiFiles = opts.paths.filter(isUiPath);
  if (!policy.enabled) {
    return {
      pass: true,
      failures: [],
      files: uiFiles,
      summary: "ui: gate disabled (ui.enabled=false)",
      tailwind: false,
      ledger: false,
      componentsJson: false,
      libraries: [],
      manifests: [],
    };
  }
  if (!policy.enforce) {
    return {
      pass: true,
      failures: [],
      files: uiFiles,
      summary: "ui: gate disabled (ui.enforce=false)",
      tailwind: false,
      ledger: false,
      componentsJson: false,
      libraries: [],
      manifests: [],
    };
  }
  if (uiFiles.length === 0) {
    return {
      pass: true,
      failures: [],
      files: [],
      summary: "ui: no frontend files changed",
      tailwind: false,
      ledger: false,
      componentsJson: false,
      libraries: [],
      manifests: [],
    };
  }

  const manifests: string[] = [];
  const deps = new Set<string>();
  let manifestTextAll = "";
  for (const p of manifestPathsFor(opts.paths)) {
    const text = await showAtRef(opts.cwd, opts.headRef, p);
    if (text === null) continue;
    manifests.push(p);
    manifestTextAll += "\n" + text;
    for (const key of dependencyKeys(text)) deps.add(key);
  }

  const react = deps.has("next") || deps.has("react") || deps.has("react-dom") || uiFiles.some((p) => /\.(tsx|jsx)$/i.test(p));

  // Tailwind: dependency in a manifest OR directives anywhere in changed /
  // common stylesheet + HTML/template files at the ref.
  let tailwind = [...deps].some((d) => d === "tailwindcss" || d.startsWith("@tailwindcss/")) || /"tailwindcss"\s*:/.test(manifestTextAll);
  if (!tailwind) {
    const twCandidates = new Set<string>([
      "app/globals.css",
      "src/index.css",
      "src/globals.css",
      "web/src/styles.css",
      "web/src/index.css",
      "web/src/App.css",
      "frontend/src/index.css",
      "tailwind.config.js",
      "tailwind.config.ts",
      "tailwind.config.mjs",
      "postcss.config.js",
      "postcss.config.mjs",
      "vite.config.ts",
      ...uiFiles.filter((p) => /\.(css|scss|less|html?)$/i.test(p)),
    ]);
    for (const p of twCandidates) {
      const text = await showAtRef(opts.cwd, opts.headRef, p);
      if (!text) continue;
      // configs must reference the plugin; stylesheets/templates must carry
      // a real directive (a comment containing the word is not a setup)
      if (TAILWIND_CONFIG_RE.test(p)) {
        // a quoted package reference (require('tailwindcss'), from
        // "tailwindcss", plugins: ["tailwindcss"]) or the v4 plugin package;
        // a bare word in a comment is not a setup.
        if (/(?:["']tailwindcss["']|@tailwindcss\/)/i.test(text)) {
          tailwind = true;
          break;
        }
      } else if (TAILWIND_DIRECTIVE_RE.test(text)) {
        tailwind = true;
        break;
      }
    }
  }

  const ledgerText = await showAtRef(opts.cwd, opts.headRef, "docs/UI_LIBRARY.md");
  const libraries = ledgerText
    ? APPROVED_LIBS.filter(({ re }) => re.test(ledgerText)).map(({ name }) => name)
    : [];
  const ledger = !!ledgerText && ledgerText.trim().length > 0 && libraries.length > 0 && LEDGER_WHY_RE.test(ledgerText);

  let componentsJson = !react;
  if (react) {
    const raw = await showAtRef(opts.cwd, opts.headRef, "components.json");
    if (raw !== null) {
      try {
        const parsed = JSON.parse(raw);
        componentsJson = !!parsed && typeof parsed === "object" && !Array.isArray(parsed);
      } catch {
        componentsJson = false;
      }
    }
  }

  const failures: UiGateFailure[] = [];
  const repairIntro =
    "The UI contract gate rejected this change. The factory requires a real UI system on web frontends — Tailwind + an approved library from the inlined `ui` skill. ";

  if (!tailwind) {
    failures.push({
      gate: "ui",
      detail: `UI change touches ${uiFiles.length} frontend file(s) (${uiFiles.slice(0, 5).join(", ")}${uiFiles.length > 5 ? " …" : ""}) but Tailwind CSS is not installed or configured.`,
      repair:
        repairIntro +
        "Install `tailwindcss` (plus the Vite/PostCSS plugin for the repo's toolchain) and wire it into the app stylesheet/entry (or the plain-Tailwind lane's setup), then rebuild. Do not hand-roll page CSS as a workaround.",
    });
  }
  if (!ledger) {
    failures.push({
      gate: "ui",
      detail: ledgerText
        ? "docs/UI_LIBRARY.md exists but does not record an approved library with its rationale (`Why:` line)."
        : "docs/UI_LIBRARY.md is missing — no approved UI library choice has been recorded.",
      repair:
        repairIntro +
        "Install an approved library (React/Next: coss / efferd / beUI via the shadcn registry; plain Tailwind: Preline free blocks) and create/update `docs/UI_LIBRARY.md` in the skill's ledger shape: `## <library> (chosen <date>, issue #<n>)`, `- Why: ...`, `- Installed: ...`, `- Theme: ...`.",
    });
  }
  if (!componentsJson) {
    failures.push({
      gate: "ui",
      detail: "React/Next UI change has no valid components.json at the branch head.",
      repair:
        repairIntro +
        "Run the library install through `npx shadcn@latest add <registry-url>` (or create the shadcn-compatible `components.json` with the approved registry entry) so vendored components live in the project, and commit the file.",
    });
  }

  const pass = failures.length === 0;
  const libLabel = libraries.length ? libraries.join(", ") : "no approved library";
  const summary = pass
    ? `ui: ${uiFiles.length} frontend file(s) checked; tailwind + ${libLabel}${react ? " + components.json" : ""} ok`
    : `ui: ${failures.length} UI contract violation(s) in ${uiFiles.length} frontend file(s)`;
  return { pass, failures, files: uiFiles, summary, tailwind, ledger, componentsJson, libraries, manifests };
}
