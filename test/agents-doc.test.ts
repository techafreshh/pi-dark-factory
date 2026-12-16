import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENTS_MD_MAX_CHARS,
  AGENTS_MD_PATH,
  evaluateAgentsDoc,
  formatAgentsDocForPrompt,
  opsAgentsLint,
  readAgentsDoc,
  readAgentsDocFrom,
} from "../src/agents-doc";

const VALID = `# Agent operating rules — Toy reader

## Project overview
Toy reader is a small web app that saves articles for later reading and keeps them searchable.

## Tech stack
TypeScript on Bun, React 19, Vite, Tailwind CSS 4, SQLite via bun:sqlite.

## Commands
\`\`\`sh
bun install
bun run dev
bun test
bun run build
\`\`\`

## Architecture and module map
\`src/pages\` owns screens; \`src/lib\` owns parsing and storage; entrypoints only compose and register.

## Conventions and patterns
Use named exports, fail closed on parse errors, and keep persistence behind the repository module.

## Testing
Tests live beside source as \`*.test.ts\`; run \`bun test\` before committing.

## Environment and secrets
Reference environment-variable names such as \`READER_API_KEY\`; never commit values.

## Do / Don't
- Do write focused behavior tests for every change.
- Don't grow a file past the quality budget.
`;

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "pdfagents-"));
  dirs.push(d);
  return d;
};

describe("evaluateAgentsDoc", () => {
  test("accepts a complete repo operating manual", () => {
    const r = evaluateAgentsDoc(VALID);
    expect(r.pass).toBe(true);
    expect(r.issues).toEqual([]);
    expect(r.sections).toEqual([
      "Project overview",
      "Tech stack",
      "Commands",
      "Architecture",
      "Conventions",
      "Do / Don't",
    ]);
    expect(r.chars).toBe(VALID.length);
  });

  test("rejects missing, short, placeholder and incomplete documents with actionable issues", () => {
    expect(evaluateAgentsDoc(null).pass).toBe(false);
    expect(evaluateAgentsDoc("").issues.join(" ")).toContain("AGENTS.md is missing");
    const short = evaluateAgentsDoc("# Rules\n## Project overview\nA tiny app.");
    expect(short.pass).toBe(false);
    expect(short.issues.join(" ")).toContain("too short");
    expect(short.issues.join(" ")).toContain("Commands");

    const placeholder = evaluateAgentsDoc(VALID.replace("Toy reader is a small", "TODO: Toy reader is a small"));
    expect(placeholder.pass).toBe(false);
    expect(placeholder.issues.join(" ")).toContain("placeholder");

    const noCommands = evaluateAgentsDoc(VALID.replace("```sh\nbun install\nbun run dev\nbun test\nbun run build\n```", "See the team wiki."));
    expect(noCommands.pass).toBe(false);
    expect(noCommands.issues.join(" ")).toContain("Commands");

    const noDoDont = evaluateAgentsDoc(VALID.replace("## Do / Don't\n- Do write focused behavior tests for every change.\n- Don't grow a file past the quality budget.\n", ""));
    expect(noDoDont.pass).toBe(false);
    expect(noDoDont.issues.join(" ")).toContain("Do / Don't");
  });

  test("fenced code blocks do not create or truncate sections (hash comments are code)", () => {
    const commented = VALID.replace("```sh\nbun install", "```sh\n# install dependencies\nbun install");
    const ok = evaluateAgentsDoc(commented);
    expect(ok.pass).toBe(true);
    expect(ok.sections).toContain("Commands");

    // a `# Architecture` line inside a fence must not satisfy the missing section
    const fake = VALID.replace(
      "## Architecture and module map\n`src/pages` owns screens; `src/lib` owns parsing and storage; entrypoints only compose and register.\n\n",
      ""
    ).replace("```sh\n", "```sh\n# Architecture\n");
    const missing = evaluateAgentsDoc(fake);
    expect(missing.pass).toBe(false);
    expect(missing.issues.join(" ")).toContain("missing the Architecture section");
  });

  test("nested fences follow CommonMark marker length (inner shorter fence does not close outer)", () => {
    const nested = `# Agent operating rules — Toy

## Project overview
Toy product used by the factory tests with a nested code sample.

## Tech stack
TypeScript on Bun and SQLite.

## Commands
\`\`\`\`md
Show a snippet:
\`\`\`sh
# Architecture
bun test
\`\`\`
\`\`\`\`

## Conventions and patterns
Use named exports and fail closed on errors.

## Do / Don't
- Do add focused tests.
- Don't grow past the budget.
`;
    const r = evaluateAgentsDoc(nested);
    expect(r.pass).toBe(false);
    expect(r.issues.join(" ")).toContain("missing the Architecture section");
    expect(r.sections).not.toContain("Architecture");
    expect(r.sections).toContain("Commands");
    expect(r.sections).toContain("Do / Don't");
  });

  test("rejects over-budget docs and obvious secret values", () => {
    const long = VALID + "\n" + "x".repeat(AGENTS_MD_MAX_CHARS);
    const r = evaluateAgentsDoc(long);
    expect(r.pass).toBe(false);
    expect(r.issues.join(" ")).toContain("budget");

    const secret = evaluateAgentsDoc(VALID.replace("Reference environment-variable names", "Use sk-abcdefghijklmnopqrstuvwxyz123456\nReference environment-variable names"));
    expect(secret.pass).toBe(false);
    expect(secret.issues.join(" ")).toContain("secret value");
  });

  test("the shipped template guides a manual draft but fails until filled in", () => {
    const template = readFileSync(join(import.meta.dir, "..", "templates", AGENTS_MD_PATH), "utf8");
    for (const heading of ["Project overview", "Tech stack", "Commands", "Architecture and module map", "Conventions and patterns", "Do / Don't"]) {
      expect(template).toContain(`## ${heading}`);
    }
    expect(evaluateAgentsDoc(template).pass).toBe(false);
    // the onboarding skill ships the same template alongside its references
    const skillTemplate = readFileSync(join(import.meta.dir, "..", ".agents", "skills", "dark-factory", "templates", AGENTS_MD_PATH), "utf8");
    expect(skillTemplate).toBe(template);
  });

  test("opsAgentsLint mirrors the validator", () => {
    const ok = opsAgentsLint(VALID);
    expect(ok.pass).toBe(true);
    const bad = opsAgentsLint("# Rules\n## Project overview\nnope");
    expect(bad.pass).toBe(false);
    expect(bad.issues.length).toBeGreaterThan(0);
  });
});

describe("formatAgentsDocForPrompt (prompt budget)", () => {
  test("returns trimmed content when in budget and caps oversized docs with a read-the-file note", () => {
    expect(formatAgentsDocForPrompt(`\n${VALID}\n`)).toBe(VALID.trim());
    expect(formatAgentsDocForPrompt("  ")).toBe("");
    expect(formatAgentsDocForPrompt(null)).toBe("");
    const long = VALID + "\n" + "y".repeat(AGENTS_MD_MAX_CHARS);
    const capped = formatAgentsDocForPrompt(long);
    expect(capped.length).toBeLessThan(long.length);
    expect(capped).toContain("AGENTS.md truncated");
    expect(capped).toContain("read the full file");
  });

  test("closes a code fence left open by truncation", () => {
    const fenced = "## Commands\n```sh\n" + "echo hello\n".repeat(4000);
    const capped = formatAgentsDocForPrompt(fenced, 500);
    expect(capped).toContain("AGENTS.md truncated");
    expect(capped).toMatch(/```\n\n…\(AGENTS\.md truncated/);
  });
});

describe("readAgentsDoc / readAgentsDocFrom", () => {
  test("prefers AGENTS.md, then CLAUDE.md, then docs/ARCHITECTURE.md", () => {
    const d = tmp();
    expect(readAgentsDoc(d)).toBeNull();
    mkdirSync(join(d, "docs"), { recursive: true });
    writeFileSync(join(d, "docs", "ARCHITECTURE.md"), "architecture rules\n");
    expect(readAgentsDoc(d)?.path).toBe("docs/ARCHITECTURE.md");
    writeFileSync(join(d, "CLAUDE.md"), "claude rules\n");
    expect(readAgentsDoc(d)?.path).toBe("CLAUDE.md");
    writeFileSync(join(d, "AGENTS.md"), "agents rules\n");
    expect(readAgentsDoc(d)).toEqual({ path: "AGENTS.md", content: "agents rules\n" });
  });

  test("reads from the first directory that carries a rules file", () => {
    const empty = tmp();
    const withRules = tmp();
    writeFileSync(join(withRules, "AGENTS.md"), "rules\n");
    expect(readAgentsDocFrom([empty, null, withRules])?.content).toBe("rules\n");
    expect(readAgentsDocFrom([empty])).toBeNull();
  });

  test("reports non-ENOENT read failures through onError before falling through", () => {
    const d = tmp();
    mkdirSync(join(d, "AGENTS.md")); // a directory makes readFileSync throw EISDIR
    writeFileSync(join(d, "CLAUDE.md"), "fallback rules\n");
    const warnings: { path: string; error: unknown }[] = [];
    const found = readAgentsDoc(d, (path, error) => warnings.push({ path, error }));
    expect(found).toEqual({ path: "CLAUDE.md", content: "fallback rules\n" });
    expect(warnings.length).toBe(1);
    expect(warnings[0].path).toContain("AGENTS.md");
  });
});
