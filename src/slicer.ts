import { resolveQuality, structureBudgetText } from "./structure";
import { resolveUiPolicy, uiContractLines } from "./ui-policy";
import type { RepoConfig } from "./types";

export interface SlicedIssue {
  title: string;
  body: string;
  /** 1-based indices of EARLIER entries this one depends on */
  dependsOn: number[];
}

export function normalizeTitle(t: string): string {
  return t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * Lenient line-based slicer output — no schema-valid JSON demanded from the
 * model. Blocks separated by a bare `---` line:
 *
 *   TITLE: Add login endpoint
 *   DEPENDS: 1
 *   BODY...
 *   ---
 *   TITLE: ...
 */
export function parseSlicerOutput(text: string): SlicedIssue[] {
  const blocks = text
    .split(/^\s*---+\s*$/m)
    .map((b) => b.trim())
    .filter(Boolean);
  const out: SlicedIssue[] = [];
  for (const block of blocks) {
    const lines = block.split("\n");
    const titleLine = lines.find((l) => /^title\s*:/i.test(l.trim()));
    if (!titleLine) continue; // tolerate preamble/prose blocks
    const title = titleLine.replace(/^title\s*:\s*/i, "").trim();
    if (!title) continue;
    const dependsLine = lines.find((l) => /^depends\s*:/i.test(l.trim()));
    const dependsOn = dependsLine
      ? (dependsLine.replace(/^depends\s*:\s*/i, "").match(/\d+/g) ?? []).map(Number)
      : [];
    const body = lines
      .filter((l) => l !== titleLine && l !== dependsLine)
      .join("\n")
      .trim();
    out.push({ title, body, dependsOn });
  }
  return out;
}

export interface SlicerOpts {
  parallel?: boolean;
  /** the repo's effective quality policy (defaults when omitted) */
  quality?: RepoConfig["quality"];
  /** the repo's effective UI policy (defaults when omitted) */
  ui?: RepoConfig["ui"];
  /** legacy shorthand: false = ui.enabled=false */
  uiEnabled?: boolean;
}

export function buildSlicerPrompt(
  prd: string,
  maxIssues: number,
  opts: SlicerOpts = {}
): string {
  const quality = resolveQuality({ quality: opts.quality });
  const uiCfg: Pick<RepoConfig, "ui"> = {
    ui: opts.ui ?? (opts.uiEnabled === false ? { enabled: false } : undefined),
  };
  const uiPolicy = resolveUiPolicy(uiCfg);
  const uiEnabled = uiPolicy.enabled;
  return [
    "You are the backlog slicer of an unattended software factory — an engineering lead decomposing the product document below into a build order that autonomous implementation laps can execute one issue at a time.",
    "",
    "PROBLEM: this product needs to be built end-to-end by autonomous laps, each working from exactly one issue, with no human available to answer questions mid-build.",
    opts.parallel
      ? "WHY: the factory runs several laps at once, each on an issue whose dependencies are closed, and lands them one at a time; independent issues that edit the same files turn into merge conflicts."
      : "WHY: the factory claims the oldest unclaimed issue per lap and must always have safe, self-contained work available.",
    "WHY NOW: this slicing runs once per project onboarding; re-runs dedupe by title, so the first cut defines the whole build.",
    "OUTCOME: at most " + maxIssues + " issues, ordered so dependencies come first.",
    "",
    "INVARIANTS:",
    "- The FIRST issue must make the product runnable end-to-end from a clean clone (a walking skeleton with the core loop, however minimal — real server, real health endpoint, no stubs and no invented external services).",
    "- The repo-root `AGENTS.md` committed at onboarding is the architecture baseline (module map, boundaries, commands, conventions) and outranks any layout you invent. Every issue must respect it; the FIRST issue must build its walking skeleton to match it with thin entrypoints (an app/router file that only composes) and domain modules — one app file holding every route and handler is a defect from day one. If `AGENTS.md` is missing (legacy repo), the FIRST issue must create it with the module map: folder responsibilities, dependency direction, and the file-size budget; later laps keep it current when module boundaries move.",
    ...(uiEnabled
      ? [
          "- If the product has a web frontend, the FIRST issue (or an explicit design-foundation issue immediately after it that every feature UI issue depends on) MUST install Tailwind CSS + an approved UI library per the factory `ui` skill: React/Next → the shadcn family (coss primitives, efferd blocks, beUI motion; `components.json` registries), plain Tailwind → Preline free blocks. It must create `components.json` (React/Next) and `docs/UI_LIBRARY.md` (the pick, why, installed components), and ensure a repo-root `DESIGN.md` exists as the PRD-derived design brief (visual direction, concrete color tokens, typography, layout and spacing, components, motion, responsive behavior, Do / Don't — project-owned, never a copied brand). If onboarding already committed `DESIGN.md`, treat it as the source of truth and cite it; if absent, the foundation issue creates it. The design-foundation issue body must carry the PRD's design direction/tokens/typography so the implementer can write or update `DESIGN.md` without reading the PRD. It must establish design tokens, typography (clean sans for UI, serif for reading where appropriate), an app shell with navigation/information architecture, responsive layout down to 360px, and loading/empty/error/disabled states following `DESIGN.md`.",
          "- Never slice UI into one-page form/table appendages: each UI issue names the screens/routes, feature module/component boundaries, and approved-library components it reuses (citing `DESIGN.md` tokens/typography and `docs/UI_LIBRARY.md`/`components.json`). A feature issue that would pile every screen into one `App.tsx`/page file must split the screen modules first as part of the issue. Custom composite widgets the approved library does not ship may use the version-pinned `@ui-sdk/*` behavior layer (React 19+ only, pinned exact version, recorded in the ledger) — never as a styled-library replacement.",
        ]
      : ["- UI libraries are DISABLED for this onboarding (ui.enabled=false): slice frontend work to build from scratch with the product's own stack; never plan component-library installs."]),
    "- Every issue is independently implementable from its own text alone: its body carries the full context.",
    "- Every issue body must carry an `## Architecture` section naming the module that owns the behavior, the entrypoints that must stay thin, and the modules it must not touch. An issue that would append a large feature to an entrypoint must split the module first as part of the issue.",
    ...(uiEnabled
      ? [
          "- Every issue that changes user-visible frontend must also carry a `## UI` section: screens/routes, navigation/IA placement, approved-library components reused from `docs/UI_LIBRARY.md`/`components.json`, design tokens/typography/theme from `DESIGN.md`, responsive behavior to 360px, loading/empty/error/disabled states, and visible acceptance criteria.",
        ]
      : []),
    "- An issue must be small enough for one implementation session; split anything bigger.",
    "- Dependencies only reference EARLIER issues, by their 1-based index in your output. Dependency honesty: list a DEPENDS only when this issue cannot be implemented or demonstrated without an earlier one — wanting a tidy build order is not a dependency.",
    ...(opts.parallel
      ? [
          "- Shared groundwork that several features would otherwise each edit (routing, schema, dependencies, app shell, navigation) goes in an early foundation issue the features depend on; independent features then touch separate files.",
        ]
      : []),
    "- The final issue delivers the complete product described in the document.",
    "- Nothing new is a valid slice: only what the product document asks for.",
    "",
    ...(quality.enabled
      ? ["STRUCTURE BUDGET — the factory's verify gate enforces it:", ...structureBudgetText(quality)]
      : ["STRUCTURE: the structure gate is DISABLED for this repo (quality.enabled=false)."]),
    "",
    "UI CONTRACT:",
    ...uiContractLines(uiCfg),
    "",
    "ISSUE BODY CONTRACT — every issue body must contain these sections:",
    "## Problem — what and why, in two sentences.",
    "## Behavior — the user-visible behavior, concretely.",
    "## Architecture — the module that owns the behavior, entrypoints that must stay thin, and the module/route/component boundaries this issue must create or respect.",
    ...(uiEnabled
      ? [
          "## UI — required when the issue changes user-visible frontend: screens/routes, layout/IA, components reused from docs/UI_LIBRARY.md, tokens/typography/theme from DESIGN.md, responsive 360px behavior, loading/empty/error/disabled states, and visible acceptance checks (screenshots desktop + 390px mobile).",
        ]
      : []),
    "## Acceptance — 2–5 Given/When/Then bullets that are mechanically checkable: status codes, exact strings, file paths, counts, timings. Ban the vague: `works correctly`, `handles errors`, `etc.`, `as appropriate`.",
    "## Notes — files/modules likely touched and integration points (optional).",
    "An acceptance bullet must be specific enough to become an automated black-box probe — the factory verifies every delivery with real HTTP probes.",
    "",
    "ACCEPTANCE: each issue's text alone lets an engineer implement it correctly without asking questions; every `Depends on` is real; every acceptance criterion is probe-able.",
    "",
    "OUTPUT FORMAT — plain text, no markdown fences, no JSON. Issues separated by a line containing only `---`:",
    "",
    "TITLE: <github issue title>",
    "DEPENDS: <comma-separated indices of earlier issues, omit the line if none>",
    "<issue body markdown with the sections above>",
    "",
    "PRODUCT DOCUMENT:",
    "",
    prd,
  ].join("\n");
}

/** Graph check the slicer can't run for itself: DEPENDS entries are 1-based
 * indices of EARLIER issues, so a self-reference, forward reference, or
 * out-of-range index can never be satisfied. The create loop used to drop
 * these silently — the dependency vanished and the chain claimed the issue
 * before the thing it needed existed (magpie postmortem 2026-10-25,
 * incidents 13/14: preview showed 8→8 and 13→13, caught only by hand). */
export function graphProblems(sliced: SlicedIssue[]): string[] {
  const out: string[] = [];
  sliced.forEach((s, i) => {
    const own = i + 1;
    for (const d of s.dependsOn) {
      if (d === own) out.push(`issue ${own} ("${s.title}") depends on itself`);
      else if (d > sliced.length) out.push(`issue ${own} ("${s.title}") depends on out-of-range index ${d} (only ${sliced.length} issues)`);
      else if (d > own) out.push(`issue ${own} ("${s.title}") forward-references issue ${d} — dependencies must come EARLIER`);
      else if (d < 1) out.push(`issue ${own} ("${s.title}") depends on out-of-range index ${d}`);
    }
  });
  return out;
}

/** Dedupe against existing issues by normalized title (re-runs never duplicate). */
export function filterNew(sliced: SlicedIssue[], existingTitles: string[]): SlicedIssue[] {
  const seen = new Set(existingTitles.map(normalizeTitle));
  return sliced.filter((s) => {
    const key = normalizeTitle(s.title);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
