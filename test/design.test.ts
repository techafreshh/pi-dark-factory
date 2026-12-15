import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DESIGN_MD_PATH,
  DESIGNER_SYSTEM,
  buildDesignPrompt,
  evaluateDesignDoc,
  generateDesignDoc,
  normalizeDesignOutput,
  opsDesignDraft,
  opsDesignLint,
} from "../src/design";
import { parseRepoConfig } from "../src/config";

const VALID = `# Design — Toy reader

## Visual direction
Calm, focused reading workspace for busy people; principles: clear hierarchy, generous whitespace, one warm accent.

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
Spacing scale 4/8/12/16/24/32px; radius 8px; max width 1120px; app shell with left sidebar navigation; subtle card borders.

## Components
Buttons, inputs, cards and tables use coss via the shadcn registry; loading skeleton, empty, error and disabled states required.

## Motion
150ms ease-out transitions for hover and press; prefers-reduced-motion disables transforms.

## Responsive behavior
Breakpoints sm 640px, md 768px, lg 1024px; below 640px the sidebar collapses to a top nav; 360px/390px mobile has no horizontal scroll.

## Do / Don't
- Do keep visible focus rings and AA contrast.
- Don't use inline styles or raw unstyled controls.
`;

const cfg = parseRepoConfig(
  {
    repo: "acme/toy",
    slug: "toy",
    models: { default: { provider: "x", model: "y" } },
    env: { mode: "host" },
  },
  "test"
);

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

describe("evaluateDesignDoc", () => {
  test("accepts a complete PRD-derived brief", () => {
    const r = evaluateDesignDoc(VALID);
    expect(r.pass).toBe(true);
    expect(r.issues).toEqual([]);
    expect(r.sections).toEqual([
      "Visual direction",
      "Color tokens",
      "Typography",
      "Layout and spacing",
      "Components",
      "Motion",
      "Responsive behavior",
      "Do / Don't",
    ]);
  });

  test("rejects missing, too-short, placeholder and incomplete documents with actionable issues", () => {
    expect(evaluateDesignDoc(null).pass).toBe(false);
    expect(evaluateDesignDoc("").issues.join(" ")).toContain("DESIGN.md is missing");
    const short = evaluateDesignDoc("# Design\n## Visual direction\nCalm app.");
    expect(short.pass).toBe(false);
    expect(short.issues.join(" ")).toContain("too short");
    expect(short.issues.join(" ")).toContain("Color tokens");
    expect(short.issues.join(" ")).toContain("Typography");

    const placeholder = VALID.replace("# Design — Toy reader", "# Design — TODO");
    const p = evaluateDesignDoc(placeholder);
    expect(p.pass).toBe(false);
    expect(p.issues.join(" ")).toContain("placeholder");

    const noTokens = VALID.replace(/#[0-9a-fA-F]{6}/g, "blue-ish");
    const noTokensCheck = evaluateDesignDoc(noTokens);
    expect(noTokensCheck.pass).toBe(false);
    expect(noTokensCheck.issues.join(" ")).toContain("Color tokens");

    const noMotion = VALID.replace(
      "## Motion\n150ms ease-out transitions for hover and press; prefers-reduced-motion disables transforms.\n\n",
      ""
    );
    const m = evaluateDesignDoc(noMotion);
    expect(m.pass).toBe(false);
    expect(m.issues.join(" ")).toContain("Motion");

    const noResponsiveRule = VALID.replace(
      "Breakpoints sm 640px, md 768px, lg 1024px; below 640px the sidebar collapses to a top nav; 360px/390px mobile has no horizontal scroll.",
      "It should look fine on small screens."
    );
    const r = evaluateDesignDoc(noResponsiveRule);
    expect(r.pass).toBe(false);
    expect(r.issues.join(" ")).toContain("Responsive behavior");

    const noDoDont = VALID.replace("## Do / Don't\n- Do keep visible focus rings and AA contrast.\n- Don't use inline styles or raw unstyled controls.\n", "");
    const d = evaluateDesignDoc(noDoDont);
    expect(d.pass).toBe(false);
    expect(d.issues.join(" ")).toContain("Do / Don't");

    // HTML guidance comments are not content and must not fail the placeholder scan
    const withComment = VALID.replace("## Motion", "<!-- TODO: revisit motion after the round-2 UI pass -->\n\n## Motion");
    expect(evaluateDesignDoc(withComment).pass).toBe(true);
  });

  test("the shipped template guides a manual draft but fails until filled in", () => {
    const template = readFileSync(join(import.meta.dir, "..", "templates", DESIGN_MD_PATH), "utf8");
    for (const heading of ["Visual direction", "Color tokens", "Typography", "Layout and spacing", "Components", "Motion", "Responsive behavior", "Do / Don't"]) {
      expect(template).toContain(`## ${heading}`);
    }
    expect(evaluateDesignDoc(template).pass).toBe(false);
  });
});

describe("buildDesignPrompt / normalizeDesignOutput", () => {
  test("prompt carries the PRD, notes, exact skeleton and no-copy-brand rule", () => {
    const p = buildDesignPrompt("Build a calm reading app.", "dark mode, warm accent");
    expect(p).toContain("Build a calm reading app.");
    expect(p).toContain("dark mode, warm accent");
    expect(p).toContain("# Design — <product name>");
    for (const heading of ["Visual direction", "Color tokens", "Typography", "Layout and spacing", "Components", "Motion", "Responsive behavior", "Do / Don't"]) {
      expect(p).toContain(`## ${heading}`);
    }
    expect(DESIGNER_SYSTEM).toContain("Never copy");
    expect(p).toContain("No placeholders");
    expect(p).toContain("360px");
  });

  test("normalizes a wrapping code fence and preamble before the first heading", () => {
    expect(normalizeDesignOutput("```markdown\n# Design — X\n\nbody\n```")).toBe("# Design — X\n\nbody");
    expect(normalizeDesignOutput("Here is the draft:\n\n# Design — X\n\nbody")).toBe("# Design — X\n\nbody");
    expect(normalizeDesignOutput("```md\n# Design — Y\nbody\n```")).toBe("# Design — Y\nbody");
  });
});

describe("generateDesignDoc", () => {
  test("retries an invalid draft with the missing issues and returns the valid one", async () => {
    const calls: any[] = [];
    const outputs = [
      "# Design — X\n## Visual direction\nCalm reading app for busy people, clear hierarchy and generous whitespace, one warm accent.",
      VALID,
    ];
    const r = await generateDesignDoc(cfg, "PRD body", "notes", {
      complete: async (opts) => {
        calls.push(opts);
        return outputs[calls.length - 1];
      },
    });
    expect(r.check.pass).toBe(true);
    expect(r.attempts).toBe(2);
    expect(r.content).toBe(VALID.trim());
    expect(calls.length).toBe(2);
    expect(calls[0].stage).toBe("plan");
    expect(calls[0].system).toBe(DESIGNER_SYSTEM);
    expect(calls[0].user).toContain("PRD body");
    expect(calls[1].user).toContain("Previous draft rejected");
    expect(calls[1].user).toContain("Color tokens");
    expect(calls[1].user).toContain("Typography");
  });

  test("throws after the retry budget with the validation issues", async () => {
    let n = 0;
    await expect(
      generateDesignDoc(cfg, "PRD body", undefined, {
        maxRetries: 1,
        complete: async () => {
          n++;
          return "# Design — X\n## Visual direction\nToo thin.";
        },
      })
    ).rejects.toThrow(/failed validation after 2 attempt/);
    expect(n).toBe(2);
  });

  test("rejects an empty PRD before calling a model", async () => {
    let called = false;
    await expect(
      generateDesignDoc(cfg, "   ", undefined, {
        complete: async () => {
          called = true;
          return VALID;
        },
      })
    ).rejects.toThrow(/PRD text is empty/);
    expect(called).toBe(false);
  });
});

describe("opsDesignDraft / opsDesignLint", () => {
  function stateWithRepo(ui?: Record<string, unknown>) {
    const dir = mkdtempSync(join(tmpdir(), "pdfdesign-"));
    dirs.push(dir);
    const repoDir = join(dir, "repos", "toy");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(
      join(repoDir, "config.json"),
      JSON.stringify({
        repo: "acme/toy",
        slug: "toy",
        default_branch: "main",
        models: { default: { provider: "x", model: "y" } },
        env: { mode: "host" },
        ...(ui ? { ui } : {}),
      })
    );
    return dir;
  }

  test("drafts through the injected completion seam and reports sections", async () => {
    const state = stateWithRepo();
    const r = await opsDesignDraft(state, "toy", "PRD text", "calm", {
      complete: async () => VALID,
    });
    expect(r.slug).toBe("toy");
    expect(r.valid).toBe(true);
    expect(r.content).toContain("## Color tokens");
    expect(r.sections.length).toBe(8);
    expect(r.chars).toBe(r.content.length);
    expect(r.attempts).toBe(1);
  });

  test("refuses an unknown repo and an empty PRD", async () => {
    const state = stateWithRepo();
    await expect(opsDesignDraft(state, "ghost", "PRD", undefined, { complete: async () => VALID })).rejects.toThrow(/not onboarded/);
    await expect(opsDesignDraft(state, "toy", "  ", undefined, { complete: async () => VALID })).rejects.toThrow(/prd_text is empty/);
  });

  test("warns when ui.enabled=false — the verb still drafts, but the gate will ignore it", async () => {
    const state = stateWithRepo({ enabled: false });
    const r = await opsDesignDraft(state, "toy", "PRD text", undefined, { complete: async () => VALID });
    expect(r.warnings.length).toBe(1);
    expect(r.warnings[0]).toContain("ui.enabled=false");
  });

  test("opsDesignLint mirrors the gate rules", () => {
    const ok = opsDesignLint(VALID);
    expect(ok.pass).toBe(true);
    expect(ok.sections.length).toBe(8);
    expect(ok.chars).toBe(VALID.length);
    const bad = opsDesignLint("# Design\n## Visual direction\nnope");
    expect(bad.pass).toBe(false);
    expect(bad.issues.length).toBeGreaterThan(0);
  });
});
