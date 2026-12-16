import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadRepoConfig } from "./config";
import { receipt } from "./receipts";
import { streamChatCompletion, type ChatCompletionOpts } from "./modelchat";
import type { RepoConfig } from "./types";

/**
 * The repo-owned DESIGN.md contract and its onboarding drafter.
 *
 * Every UI repo carries a project-owned `DESIGN.md` at its root, derived from
 * the PRD during onboarding (or by the design-foundation lap for older repos).
 * The same `evaluateDesignDoc` rules drive:
 *   - the onboarding `design` verb (draft generation + retry + `--lint`),
 *   - the deterministic UI gate in verify (`src/ui-policy.ts`),
 *   - prompt/review obligations in plan, implement, review and acceptance.
 *
 * The document is a committed visual source of truth, never a copied brand
 * identity: the generator is explicitly told to derive an original system
 * from the product's PRD and design notes.
 */
export const DESIGN_MD_PATH = "DESIGN.md";

export interface DesignDocCheck {
  pass: boolean;
  /** actionable missing/invalid items (empty when pass) */
  issues: string[];
  /** required sections found at headings */
  sections: string[];
}

export interface DesignSectionRequirement {
  name: string;
  matchHeading: (headings: string[]) => boolean;
  /** optional validation of the selected section's body */
  checkBody?: (body: string) => string | null;
}

function parseSections(text: string): { heading: string; body: string }[] {
  const lines = text.split("\n");
  const out: { heading: string; body: string }[] = [];
  let current: { heading: string; lines: string[] } | null = null;
  for (const line of lines) {
    const m = /^(#{1,3})\s+(.+?)\s*$/.exec(line);
    if (m) {
      if (current) out.push({ heading: current.heading, body: current.lines.join("\n") });
      current = { heading: m[2], lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) out.push({ heading: current.heading, body: current.lines.join("\n") });
  // HTML guidance comments are not content; strip them from bodies
  return out.map((s) => ({ heading: s.heading, body: s.body.replace(/<!--[\s\S]*?-->/g, "").trim() }));
}

/** Drop HTML guidance comments before content checks, so a complete document
 *  may keep `<!-- ... -->` notes without tripping the placeholder scan. */
function visibleMarkdown(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, "");
}

function colorTokenCount(body: string): number {
  const hex = new Set((body.match(/#[0-9a-fA-F]{3,8}\b/g) ?? []).map((h) => h.toLowerCase()));
  const vars = body.match(/--[a-zA-Z0-9-]+\s*:/g) ?? [];
  const funcs = body.match(/\b(?:oklch|hsl|rgba?|hsla?)\(/gi) ?? [];
  return hex.size + vars.length + funcs.length;
}

const SECTION_REQUIREMENTS: DesignSectionRequirement[] = [
  { name: "Visual direction", matchHeading: (h) => h.some((x) => /\b(visual direction|design direction|visual theme|visual language|design principles?)\b/i.test(x)) },
  {
    name: "Color tokens",
    matchHeading: (h) => h.some((x) => /\b(colou?rs?|palette|tokens)\b/i.test(x)),
    checkBody: (b) => (colorTokenCount(b) >= 2 ? null : "Color tokens section needs concrete values (at least two hex/oklch/rgb colors or CSS custom properties)"),
  },
  {
    name: "Typography",
    matchHeading: (h) => h.some((x) => /\b(typography|type scale|type system|fonts?)\b/i.test(x)),
    checkBody: (b) => (/\b(font|sans|serif|mono|weight|px|rem|clamp)\b/i.test(b) ? null : "Typography section needs font families/scale/weights"),
  },
  { name: "Layout and spacing", matchHeading: (h) => h.some((x) => /\b(layout|spacing|grid|surfaces?|elevation)\b/i.test(x)) },
  { name: "Components", matchHeading: (h) => h.some((x) => /\bcomponents?\b/i.test(x)) },
  { name: "Motion", matchHeading: (h) => h.some((x) => /\b(motion|animation|transitions?)\b/i.test(x)) },
  {
    name: "Responsive behavior",
    matchHeading: (h) => h.some((x) => /\b(responsive|breakpoints?|mobile)\b/i.test(x)),
    checkBody: (b) => (/\b(360|375|390|mobile|breakpoint|sm:|md:|lg:)\b/i.test(b) ? null : "Responsive behavior section must name mobile/breakpoint rules (e.g. 360px/390px)"),
  },
  {
    name: "Do / Don't",
    matchHeading: (h) =>
      h.some((x) => /\bdo(?:'s)?\b/i.test(x) && /\bdon'?t\b/i.test(x)) ||
      (h.some((x) => /^do(?:'s)?\b/i.test(x)) && h.some((x) => /^don'?t\b/i.test(x))),
  },
];

const PLACEHOLDER_RE = /\b(TBD|TODO|FIXME|PLACEHOLDER)\b|<(?:product|replace|your)[^>\n]*>|lorem ipsum/i;

/** Lenient structural validator for a committed DESIGN.md. Shared by the UI
 *  gate, the onboarding `design` caller and the generator's retry loop. */
export function evaluateDesignDoc(text: string | null | undefined): DesignDocCheck {
  const raw = (text ?? "").trim();
  if (!raw) return { pass: false, issues: [`${DESIGN_MD_PATH} is missing — the repo has no committed PRD-derived design brief`], sections: [] };
  const visible = visibleMarkdown(raw);
  const issues: string[] = [];
  if (visible.trim().length < 200) issues.push(`${DESIGN_MD_PATH} is too short to be a usable design brief (needs concrete tokens, type, layout and rules)`);
  if (PLACEHOLDER_RE.test(visible)) issues.push(`${DESIGN_MD_PATH} still contains placeholders (TODO/TBD/<...>) — fill in real product-specific content`);
  const sections = parseSections(visible);
  const found: string[] = [];
  for (const req of SECTION_REQUIREMENTS) {
    const matches = sections.filter((s) => req.matchHeading([s.heading]));
    if (matches.length === 0) {
      issues.push(`${DESIGN_MD_PATH} is missing the ${req.name} section`);
      continue;
    }
    if (req.checkBody) {
      const body = matches.map((s) => s.body).join("\n").trim();
      const problem = req.checkBody(body);
      if (problem) {
        issues.push(problem);
        continue;
      }
    }
    found.push(req.name);
  }
  return { pass: issues.length === 0, issues, sections: found };
}

export const DESIGNER_SYSTEM = [
  "You are the design lead of an unattended software factory (pi-dark-factory).",
  "You write a project-owned DESIGN.md visual brief derived ONLY from the product PRD and the operator's design notes.",
  "Never copy, name or imitate a famous brand/website (no 'like Linear/Stripe/Apple/Vercel') and never reproduce an existing site's exact palette or typography.",
  "Answer ONLY with the Markdown DESIGN.md document — no preamble, no code fences, no questions.",
].join("\n");

export function buildDesignPrompt(prdText: string, notes?: string | null): string {
  return [
    "Draft the repository-root `DESIGN.md` for this product, derived from the PRD below.",
    "",
    "The document is the project's committed visual source of truth. Plan, implement, review and acceptance agents will read it, so every token and rule must be concrete and usable without guessing.",
    "",
    "## Required structure — use these exact sections (in this order)",
    "",
    "# Design — <product name>",
    "## Visual direction",
    "## Color tokens",
    "## Typography",
    "## Layout and spacing",
    "## Components",
    "## Motion",
    "## Responsive behavior",
    "## Do / Don't",
    "",
    "Requirements:",
    "- Visual direction: mood/personality, product goals and audience from the PRD; state the principles that should make this product feel like itself, not a template.",
    "- Color tokens: named roles (background, surface, text, muted, primary, accent, destructive, border, focus) with real concrete values — at least four hex/oklch/rgb values or CSS custom properties (and note light/dark strategy).",
    "- Typography: font families/stacks (UI sans, reading serif where appropriate, mono), type scale, weights and usage rules.",
    "- Layout and spacing: spacing scale, radii, max widths, grid/app-shell/navigation information architecture, surfaces/elevation.",
    "- Components: conventions for buttons, forms/inputs, cards, tables, navigation, modals; approved-library rules from the factory `ui` skill (React/Next → shadcn family coss/efferd/beUI; plain Tailwind → Preline). Do not install anything here — this is the design brief.",
    "- Motion: interaction feedback/transition rules and prefers-reduced-motion behaviour.",
    "- Responsive behavior: breakpoints including 360px/390px mobile layout, navigation collapse, no horizontal overflow.",
    "- Do / Don't: explicit rules including accessibility (focus, contrast, keyboard), loading/empty/error/disabled states, and anti-patterns to avoid.",
    "- No placeholders (TODO/TBD/<...>), no copied brand identity, no generic 'modern/minimal' filler without concrete values.",
    "- Original and project-owned: derive the visual language from the product in the PRD and the operator notes.",
    ...(notes && notes.trim()
      ? ["", "## Operator design notes (authoritative for taste/direction)", "", notes.trim()]
      : []),
    "",
    "## PRD",
    "",
    prdText.trim(),
  ].join("\n");
}

/** Lenient output cleanup: strip a single wrapping markdown fence and any
 *  preamble before the first top-level heading. */
export function normalizeDesignOutput(text: string): string {
  let t = text.trim();
  const fence = /^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i.exec(t);
  if (fence) t = fence[1].trim();
  const firstHeading = /^#\s+/m.exec(t);
  if (firstHeading && firstHeading.index !== undefined && firstHeading.index > 0) t = t.slice(firstHeading.index).trim();
  return t;
}

export type ChatCompletionFn = (opts: ChatCompletionOpts) => Promise<string>;

export interface DesignDraftOpts {
  /** test seam: inject a completion function instead of the curl transport */
  complete?: ChatCompletionFn;
  /** extra validation retries after the first attempt (default 2) */
  maxRetries?: number;
}

export interface DesignDraft {
  content: string;
  check: DesignDocCheck;
  attempts: number;
}

const DESIGN_TIMEOUT_MS = 300_000;

export async function generateDesignDoc(
  cfg: RepoConfig,
  prdText: string,
  notes?: string | null,
  opts: DesignDraftOpts = {}
): Promise<DesignDraft> {
  const prd = (prdText ?? "").trim();
  if (!prd) throw new Error("design: PRD text is empty — nothing to derive DESIGN.md from");
  const complete = opts.complete ?? streamChatCompletion;
  const maxAttempts = 1 + Math.max(0, opts.maxRetries ?? 2);
  let last = "";
  let lastCheck: DesignDocCheck = { pass: false, issues: [], sections: [] };
  let feedback = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const user =
      buildDesignPrompt(prd, notes) +
      (feedback ? `\n\n## Previous draft rejected — fix these issues and reply with the complete DESIGN.md only\n${feedback}` : "");
    const raw = await complete({
      cfg,
      stage: "plan",
      system: DESIGNER_SYSTEM,
      user,
      maxTokens: 32768,
      reasoningEffort: "low",
      timeoutMs: DESIGN_TIMEOUT_MS,
      label: "design",
    });
    const content = normalizeDesignOutput(raw);
    last = content;
    lastCheck = evaluateDesignDoc(content);
    if (lastCheck.pass) return { content, check: lastCheck, attempts: attempt };
    feedback = lastCheck.issues.map((i) => `- ${i}`).join("\n");
  }
  throw new Error(
    `design draft failed validation after ${maxAttempts} attempt(s): ${lastCheck.issues.join("; ") || "unknown issue"}` +
      (last ? ` (draft was ${last.length} chars)` : "")
  );
}

/** Onboarding-side draft endpoint: loads the onboarded repo's config and
 *  generates a validated DESIGN.md draft. Nothing is written to the product
 *  repo here — the onboarding flow shows it, gets approval, and commits it. */
export async function opsDesignDraft(
  stateDir: string,
  slug: string,
  prdText: string,
  notes?: string | null,
  opts: DesignDraftOpts = {}
): Promise<{ slug: string; content: string; chars: number; attempts: number; valid: true; sections: string[]; warnings: string[] }> {
  const cfgPath = join(stateDir, "repos", slug, "config.json");
  if (!existsSync(cfgPath)) throw new Error(`repo ${slug} is not onboarded`);
  const cfg = loadRepoConfig(cfgPath);
  if (!(prdText ?? "").trim()) throw new Error("design: prd_text is empty — pass the repo PRD with --prd-file");
  const warnings =
    cfg.ui?.enabled === false
      ? ["config ui.enabled=false — DESIGN.md is generated but the verify UI gate will ignore it until UI is enabled"]
      : [];
  const r = await generateDesignDoc(cfg, prdText, notes, opts);
  receipt(stateDir, `design: draft generated for ${slug} (${r.content.length} chars, ${r.attempts} attempt(s))`, slug);
  return { slug, content: r.content, chars: r.content.length, attempts: r.attempts, valid: true, sections: r.check.sections, warnings };
}

/** Pure validator exposed by the design lint route / CLI `--lint`. */
export function opsDesignLint(content: string): { pass: boolean; issues: string[]; sections: string[]; chars: number } {
  const text = typeof content === "string" ? content : "";
  const check = evaluateDesignDoc(text);
  return { pass: check.pass, issues: check.issues, sections: check.sections, chars: text.length };
}
