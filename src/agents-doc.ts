import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The repo-owned AGENTS.md operating contract and its validator.
 *
 * Every repo gets a repo-root `AGENTS.md` during onboarding (the dark-factory
 * onboarding skill drafts it from the repo + PRD and the operator commits it).
 * Every lap stage receives its contents in the stage brief (plan, implement,
 * review, acceptance), so the repo's own module map, commands and conventions
 * travel into the unattended run instead of being rediscovered per attempt.
 *
 * The deterministic `agents --lint` verb validates the same rules onboarding
 * uses before committing; the lint never generates or rewrites the file.
 */
export const AGENTS_MD_PATH = "AGENTS.md";

/** Files read as the repo operating rules, in precedence order. `AGENTS.md`
 *  is the factory's canonical name; the fallbacks keep older repos
 *  (`CLAUDE.md` or `docs/ARCHITECTURE.md`) injectable until onboarding (or
 *  the first lap) writes `AGENTS.md`. */
export const AGENTS_MD_READ_PATHS = [AGENTS_MD_PATH, "CLAUDE.md", "docs/ARCHITECTURE.md"] as const;

/** Hard size budget: the file is injected into every agent stage prompt. */
export const AGENTS_MD_MAX_CHARS = 12_000;
export const AGENTS_MD_PROMPT_MAX_CHARS = AGENTS_MD_MAX_CHARS;

export interface AgentsDocCheck {
  pass: boolean;
  /** actionable missing/invalid items (empty when pass) */
  issues: string[];
  /** required sections found at headings */
  sections: string[];
  chars: number;
}

interface AgentsSectionRequirement {
  name: string;
  matchHeading: (headings: string[]) => boolean;
  checkBody?: (body: string) => string | null;
}

function parseSections(text: string): { heading: string; body: string }[] {
  const lines = text.split("\n");
  const out: { heading: string; body: string }[] = [];
  let current: { heading: string; lines: string[] } | null = null;
  let fence: string | null = null; // opening marker (char + length) while inside a fence
  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    const closing = /^\s*(`{3,}|~{3,})\s*$/.exec(line)?.[1];
    const wasInFence = fence !== null;
    if (fence === null) {
      if (fenceMatch) fence = fenceMatch[1];
    } else if (closing && closing[0] === fence[0] && closing.length >= fence.length) {
      fence = null;
    }
    // a shell/python/etc. comment (`# comment`) inside a fence is code, not a
    // heading: parsing it as one truncates the section and can fake a section
    const m = !wasInFence && !fenceMatch ? /^(#{1,4})\s+(.+?)\s*$/.exec(line) : null;
    if (m) {
      if (current) out.push({ heading: current.heading, body: current.lines.join("\n") });
      current = { heading: m[2], lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) out.push({ heading: current.heading, body: current.lines.join("\n") });
  return out.map((s) => ({ heading: s.heading, body: s.body.trim() }));
}

/** Close a code fence left open by truncation so the prompt stays well-formed. */
function closeOpenFence(text: string): string {
  let open: string | null = null;
  for (const line of text.split("\n")) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    const closing = /^\s*(`{3,}|~{3,})\s*$/.exec(line)?.[1];
    if (open === null) {
      if (fenceMatch) open = fenceMatch[1];
    } else if (closing && closing[0] === open[0] && closing.length >= open.length) {
      open = null;
    }
  }
  return open ? `\n${open}` : "";
}

const PLACEHOLDER_RE = /\b(TBD|TODO|FIXME|PLACEHOLDER)\b|<(?:product|replace|your|owner)[^>\n]*>|lorem ipsum/i;
const SECRET_VALUE_RE = /\b(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/;

const SECTION_REQUIREMENTS: AgentsSectionRequirement[] = [
  {
    name: "Project overview",
    matchHeading: (h) => h.some((x) => /\b(project overview|overview|what this (?:project|product|repo) is|purpose|about)\b/i.test(x)),
  },
  {
    name: "Tech stack",
    matchHeading: (h) => h.some((x) => /\b(tech stack|stack|technologies|technology|languages?)\b/i.test(x)),
  },
  {
    name: "Commands",
    matchHeading: (h) => h.some((x) => /\b(commands?|dev(?:elopment)? commands?|build (?:and|&) test|common commands)\b/i.test(x)),
    checkBody: (b) =>
      /```|`[^`\n]+`|\b(?:npm|pnpm|yarn|bun|deno|node|python3?|pip|pytest|uv|make|cargo|go (?:build|test|run)|docker(?: compose)?|composer|mvn|gradle|dotnet|just)\b/i.test(b)
        ? null
        : "Commands section needs concrete commands (a fenced block or inline code) for install/dev/build/test/lint",
  },
  {
    name: "Architecture",
    matchHeading: (h) =>
      h.some((x) => /\b(architecture|structure|module map|codebase (?:layout|structure)|directory (?:layout|structure)|organization|organisation|layout)\b/i.test(x)),
  },
  {
    name: "Conventions",
    matchHeading: (h) => h.some((x) => /\b(conventions?|patterns?|standards?|style|house rules?|guidelines?)\b/i.test(x)),
  },
  {
    name: "Do / Don't",
    matchHeading: (h) =>
      h.some((x) => /\bdo(?:'s)?\b/i.test(x) && /\bdon'?t\b/i.test(x)) ||
      (h.some((x) => /^do(?:'s)?\b/i.test(x)) && h.some((x) => /^don'?t\b/i.test(x))),
  },
];

/** Lenient structural validator for a committed AGENTS.md. Shared by the
 *  onboarding `agents --lint` verb and the daemon lint route. */
export function evaluateAgentsDoc(text: string | null | undefined): AgentsDocCheck {
  const raw = typeof text === "string" ? text : "";
  const chars = raw.length;
  const visible = raw.replace(/<!--[\s\S]*?-->/g, "");
  if (!visible.trim()) {
    return {
      pass: false,
      issues: [`${AGENTS_MD_PATH} is missing — the repo has no committed agent operating manual`],
      sections: [],
      chars,
    };
  }
  const issues: string[] = [];
  if (visible.trim().length < 300)
    issues.push(
      `${AGENTS_MD_PATH} is too short to be a useful operating manual (needs concrete project, stack, commands, architecture and conventions)`
    );
  if (raw.length > AGENTS_MD_MAX_CHARS)
    issues.push(
      `${AGENTS_MD_PATH} is ${raw.length} chars — over the ${AGENTS_MD_MAX_CHARS}-char budget injected into every lap stage; trim it and link deeper docs instead`
    );
  if (PLACEHOLDER_RE.test(visible))
    issues.push(`${AGENTS_MD_PATH} still contains placeholders (TODO/TBD/<...>) — fill in real repo-specific guidance`);
  if (SECRET_VALUE_RE.test(visible))
    issues.push(`${AGENTS_MD_PATH} contains what looks like a real secret value — it is committed; reference environment-variable NAMES only`);

  const sections = parseSections(visible);
  const found: string[] = [];
  for (const req of SECTION_REQUIREMENTS) {
    const matches = sections.filter((s) => req.matchHeading([s.heading]));
    if (matches.length === 0) {
      issues.push(`${AGENTS_MD_PATH} is missing the ${req.name} section`);
      continue;
    }
    const body = matches.map((s) => s.body).join("\n").trim();
    if (body.length < 20) {
      issues.push(`${AGENTS_MD_PATH} ${req.name} section is empty — add concrete repo-specific content`);
      continue;
    }
    if (req.checkBody) {
      const problem = req.checkBody(body);
      if (problem) {
        issues.push(problem);
        continue;
      }
    }
    found.push(req.name);
  }
  return { pass: issues.length === 0, issues, sections: found, chars };
}

/** Pure validator exposed by the `agents --lint` route/CLI verb. */
export function opsAgentsLint(content: string): AgentsDocCheck {
  return evaluateAgentsDoc(typeof content === "string" ? content : "");
}

/** Trim to the per-stage prompt budget; an over-budget doc keeps the head and
 *  tells the agent to read the complete file from the checkout. */
export function formatAgentsDocForPrompt(content: string | null | undefined, maxChars = AGENTS_MD_PROMPT_MAX_CHARS): string {
  const trimmed = (content ?? "").trim();
  if (!trimmed) return "";
  if (trimmed.length <= maxChars) return trimmed;
  const head = trimmed.slice(0, maxChars).trimEnd();
  return (
    head +
    closeOpenFence(head) +
    `\n\n…(AGENTS.md truncated at ${maxChars} chars — read the full file at the repo root before continuing.)`
  );
}

export type AgentsDocReadWarn = (path: string, error: unknown) => void;

/** Read the operating rules from a checkout. Returns the first non-empty
 *  candidate in `AGENTS_MD_READ_PATHS` order. Missing candidates fall
 *  through silently; any other read failure (permissions, a directory named
 *  AGENTS.md, I/O) is reported through `onError` before trying the next one. */
export function readAgentsDoc(dir: string, onError?: AgentsDocReadWarn): { path: string; content: string } | null {
  for (const rel of AGENTS_MD_READ_PATHS) {
    const p = join(dir, rel);
    try {
      const content = readFileSync(p, "utf8");
      if (content.trim()) return { path: rel, content };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") onError?.(p, e);
    }
  }
  return null;
}

/** Read from the first directory that carries an operating-rules file. */
export function readAgentsDocFrom(
  dirs: (string | null | undefined)[],
  onError?: AgentsDocReadWarn
): { path: string; content: string } | null {
  for (const dir of dirs) {
    if (!dir) continue;
    const found = readAgentsDoc(dir, onError);
    if (found) return found;
  }
  return null;
}
