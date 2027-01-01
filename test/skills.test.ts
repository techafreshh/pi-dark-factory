import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectSkillsB64, skillsSourceDir, syncHostSkills } from "../src/skills";
import { sh } from "../src/sh";

let dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "pdfskills-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
  delete process.env.PDF_SKILLS_DIR;
});

describe("collectSkillsB64 (factory skills channel)", () => {
  test("null when the directory is absent", () => {
    expect(collectSkillsB64(join(tmpdir(), "pdfskills-absent-xyz"))).toBeNull();
  });

  test("null when empty or dotfiles-only", () => {
    const d = tmp();
    expect(collectSkillsB64(d)).toBeNull();
    writeFileSync(join(d, ".hidden"), "x");
    expect(collectSkillsB64(d)).toBeNull();
  });

  test("a skill tree tars and round-trips byte-identical through the driver's pipeline", async () => {
    const d = tmp();
    mkdirSync(join(d, "demo", "refs"), { recursive: true });
    writeFileSync(join(d, "demo", "SKILL.md"), "---\nname: demo\n---\n\nbody\n");
    writeFileSync(join(d, "demo", "refs", "notes.md"), "support file\n");
    const b64 = collectSkillsB64(d);
    expect(b64).not.toBeNull();
    const out = tmp();
    await sh(["bash", "-c", `printf %s '${b64}' | base64 -d | tar xzf - -C '${out}'`]);
    expect(readFileSync(join(out, "demo", "SKILL.md"), "utf8")).toBe("---\nname: demo\n---\n\nbody\n");
    expect(readFileSync(join(out, "demo", "refs", "notes.md"), "utf8")).toBe("support file\n");
  });

  test("the real checkout tree produces a payload — machines get the shipped skills", () => {
    expect(collectSkillsB64(skillsSourceDir())).not.toBeNull();
  });

  test("the shipped tree carries the ui router with all four libraries and real commands", () => {
    const skill = readFileSync(join(skillsSourceDir(), "ui", "SKILL.md"), "utf8");
    expect(skill).toContain("name: ui");
    for (const lib of ["coss", "efferd", "Preline", "beUI", "transitions-dev", "web-design-guidelines"]) expect(skill).toContain(lib);
    // the install surface: MCP-first routing plus registry CLI fallbacks
    expect(skill).toContain("npx shadcn@latest add");
    expect(skill).toContain("npx shadcn@latest add @coss/<name>");
    expect(skill).toContain("Section-shaped pages start from blocks");
    expect(skill).toContain("MCP is the fleet's primary catalog path");
    expect(skill).toContain("mcp__<server>__<tool>");
    expect(skill).toContain("https://beui.dev/r");
    expect(skill).toContain("efferd.com/r/{style}/{name}.json");
    expect(skill).toContain("UI libraries: DISABLED for"); // names the runtime-context line it obeys
    expect(skill).toContain("ui.enabled=false");
    // DESIGN.md visual brief + additive @ui-sdk behavior layer rules
    expect(skill).toContain("DESIGN.md");
    expect(skill).toContain("PRD-derived");
    expect(skill).toContain("@ui-sdk");
    expect(skill).toContain("React 19+");
    expect(skill).toContain("@ui-sdk/core/testing");
    expect(skill).toContain("docs/llms.txt");
    expect(skill).toContain("@ui-sdk/core@<x.y.z>");
  });

  test("the shipped tree carries the companion skills (audit, motion, readme)", () => {
    const audit = readFileSync(join(skillsSourceDir(), "web-design-guidelines", "SKILL.md"), "utf8");
    // the live-fetch rule is the skill's whole point — never audit from memory
    expect(audit).toContain("web-interface-guidelines/main/command.md");
    expect(audit).toContain("git diff --name-only"); // lap-diff default target
    const t = readFileSync(join(skillsSourceDir(), "transitions-dev", "SKILL.md"), "utf8");
    expect(t).toContain("transitions-dev");
    expect(t).toContain("prefers-reduced-motion");
    expect(existsSync(join(skillsSourceDir(), "transitions-dev", "12-error-state-shake.md"))).toBe(true);
    expect(existsSync(join(skillsSourceDir(), "transitions-dev", "_root.css"))).toBe(true);
    const readme = readFileSync(join(skillsSourceDir(), "create-readme", "SKILL.md"), "utf8");
    expect(readme).toContain("README.md");
    expect(readme).toContain("GFM");
    const swe = readFileSync(join(skillsSourceDir(), "software-engineering", "SKILL.md"), "utf8");
    expect(swe).toContain("name: software-engineering");
    expect(swe).toContain("The ratchet");
    expect(swe).toContain("Split by seam");
    expect(swe).toContain("Fastify");
    expect(swe).toContain("Inherited debt");
  });

  test("the shipped prd-acceptance skill teaches the e2e >= 0.5 config shape", () => {
    // defineConfig was removed in e2e 0.5; a walk that imported it wrote a
    // config that failed to load (CONFIG_LOAD_FAILED) and silently disabled
    // the e2e gate on every later lap (prymal, Dec 2026)
    const skill = readFileSync(join(skillsSourceDir(), "prd-acceptance", "SKILL.md"), "utf8");
    expect(skill).toContain('import type { E2EConfig } from "e2e";');
    expect(skill).toContain("satisfies E2EConfig;");
    expect(skill).toContain("Never use `defineConfig`");
    expect(skill).not.toContain('import { defineConfig }');
  });
});

describe("syncHostSkills (host-side install)", () => {
  test("installs, updates, and clears the host tree", () => {
    const src = tmp();
    const target = tmp();
    mkdirSync(join(src, "demo"));
    writeFileSync(join(src, "demo", "SKILL.md"), "v1\n");
    process.env.PDF_SKILLS_DIR = src;
    expect(syncHostSkills(target)).toBe(true);
    expect(readFileSync(join(target, "demo", "SKILL.md"), "utf8")).toBe("v1\n");
    writeFileSync(join(src, "demo", "SKILL.md"), "v2\n");
    expect(syncHostSkills(target)).toBe(true);
    expect(readFileSync(join(target, "demo", "SKILL.md"), "utf8")).toBe("v2\n");
    rmSync(join(src, "demo"), { recursive: true, force: true });
    expect(syncHostSkills(target)).toBe(false);
    expect(existsSync(target)).toBe(false);
  });

  test("an unchanged tree does not churn the install (hash gate)", () => {
    const src = tmp();
    const target = tmp();
    mkdirSync(join(src, "demo"));
    writeFileSync(join(src, "demo", "SKILL.md"), "stable\n");
    process.env.PDF_SKILLS_DIR = src;
    expect(syncHostSkills(target)).toBe(true);
    const stamped = readFileSync(join(target, "demo", "SKILL.md"));
    expect(syncHostSkills(target)).toBe(true);
    expect(readFileSync(join(target, "demo", "SKILL.md")).equals(stamped)).toBe(true);
  });
});

describe("repo operator skills (.agents/skills — the installer reads these)", () => {
  const fm = (file: string) => {
    const text = readFileSync(file, "utf8");
    const m = /^---\n([\s\S]*?)\n---/.exec(text);
    if (!m) throw new Error(`no frontmatter block in ${file}`);
    return m[1];
  };

  test("every operator skill has a valid frontmatter block with name matching its directory", () => {
    // caught live 2026-11-05: a rename pass deleted the `name:` field and the
    // skills.sh installer skipped both skills ("missing required frontmatter
    // field(s): name" / YAML parse error on a mangled first line)
    const base = join(import.meta.dir, "..", ".agents", "skills");
    for (const dir of ["dark-factory", "dark-factory-setup", "create-readme"]) {
      const block = fm(join(base, dir, "SKILL.md"));
      const name = /(?:^|\n)name:\s*(\S+)/.exec(block)?.[1];
      expect(name, `[${dir}] name`).toBe(dir);
      const desc = /(?:^|\n)description:\s*\S/.test(block);
      expect(desc, `[${dir}] description`).toBe(true);
    }
  });

  test("onboarding interviews every config decision — acceptance and ui included", () => {
    // the live complaint (2026-12-07): onboarding asked models/scenarios and
    // silently left e2e / prd_check / security / ui at their defaults. The
    // interview table is the contract; keep every decision named.
    const base = join(import.meta.dir, "..", ".agents", "skills", "dark-factory");
    const onboarding = readFileSync(join(base, "references", "onboarding.md"), "utf8");
    for (const key of [
      "one question at a time",
      "acceptance.e2e",
      "acceptance.prd_check",
      "acceptance.security",
      "acceptance.security_public",
      "ui.enabled",
      "ui.enforce",
      "ui.visual_gate",
      "discoveries.auto_file",
      "pi.web.search",
      "scheduling",
      "trusted_authors",
      "secrets",
      "quality.max_file_lines",
    ])
      expect(onboarding).toContain(key);
    // the per-mode env table is the anti-trap: boxd's loader default is an old
    // literal, and daytona/e2b default to an empty snapshot — a hand-written
    // config that only flips env.mode silently loses the dev base
    expect(onboarding).toContain("Per-mode `env` blocks");
    for (const snippet of [
      '"boxd":{"snapshot":"shared-base"}',
      '"daytona":{"snapshot":"shared-base"}',
      '"e2b":{"snapshot":"shared-base"}',
      '"docker_cloud":{"snapshot":"shared-base","ttl_minutes":120}',
    ])
      expect(onboarding).toContain(snippet);
    // both shipped starting points must surface the decisions, not just the
    // loader defaults (the agent starts from these templates)
    for (const file of ["config.example.json", "config.docker-cloud.example.json"]) {
      const tpl = JSON.parse(readFileSync(join(base, "templates", file), "utf8"));
      for (const key of ["acceptance", "ui", "discoveries", "scheduling", "secrets", "quality"]) expect(tpl[key], `${file} ${key}`).toBeDefined();
      expect(tpl.ui.enforce, `${file} ui.enforce`).toBe(true);
      expect(tpl.ui.visual_gate, `${file} ui.visual_gate`).toBe(true);
    }
    const repoConfig = JSON.parse(readFileSync(join(import.meta.dir, "..", "templates", "repo.config.json"), "utf8"));
    expect(repoConfig.ui).toMatchObject({ enabled: true, enforce: true, visual_gate: true });
    const uiDoc = readFileSync(join(import.meta.dir, "..", "docs", "ui-quality.md"), "utf8");
    expect(uiDoc).toContain("VISUAL: PASS");
    expect(uiDoc).toContain("docs/UI_LIBRARY.md");
    expect(uiDoc).toContain("ui.visual_gate");
    expect(uiDoc).toContain("DESIGN.md");
    expect(uiDoc).toContain("@ui-sdk");
    // onboarding sets up the design baseline before backlog/first lap
    expect(onboarding).toContain("Stage 2b — Design baseline");
    expect(onboarding).toContain("DESIGN.md");
    expect(onboarding).toContain("dark-factory design SLUG --prd-file PRD.md");
    expect(onboarding).toContain("design SLUG --lint --file DESIGN.md");
    expect(onboarding).toContain("commit `DESIGN.md`");
    const cliRef = readFileSync(join(base, "references", "cli.md"), "utf8");
    expect(cliRef).toContain("design SLUG --prd-file F");
    expect(cliRef).toContain("design SLUG --lint --file F");
    // onboarding also authors and commits the repo's AGENTS.md operating manual
    expect(onboarding).toContain("Stage 2c — Agent operating rules (AGENTS.md)");
    expect(onboarding).toContain("dark-factory agents SLUG --lint --file AGENTS.md");
    expect(onboarding).toContain("commit `AGENTS.md`");
    expect(cliRef).toContain("agents SLUG --lint --file F");
    const agentsTpl = readFileSync(join(import.meta.dir, "..", "templates", "AGENTS.md"), "utf8");
    expect(agentsTpl).toContain("## Project overview");
    expect(agentsTpl).toContain("## Commands");
    expect(agentsTpl).toContain("## Do / Don't");
    // the shipped template carries the full skeleton
    const designTpl = readFileSync(join(import.meta.dir, "..", "templates", "DESIGN.md"), "utf8");
    expect(designTpl).toContain("## Visual direction");
    expect(designTpl).toContain("## Color tokens");
    expect(designTpl).toContain("## Do / Don't");
  });

  test("operations docs carry the stops an operator must recognize", () => {
    // these are engine behaviors the agent otherwise misreads as a wedge:
    // a fleet-wide ceiling, the repo-idle lock on long verbs, security
    // findings that re-file without wontfix, acceptance's caps, slot parking,
    // and the post-merge regression issue.
    const base = join(import.meta.dir, "..", ".agents", "skills", "dark-factory");
    const ops = readFileSync(join(base, "references", "operations.md"), "utf8");
    for (const s of [
      "fleet daily attempt ceiling",
      "wontfix",
      "acceptance SLUG --status",
      "PDF_SLOT_WAIT_MS",
      "post-merge regression",
      "merge queue",
      "[e2e]",
      "daily acceptance cap",
    ])
      expect(ops).toContain(s);
    const cli = readFileSync(join(base, "references", "cli.md"), "utf8");
    for (const s of ["--from BASE", "Long verbs need an idle repo", "status --format json", "merge_queue", "scenario --test", "security-scan"])
      expect(cli).toContain(s);
    const server = readFileSync(join(base, "references", "server-side.md"), "utf8");
    for (const s of ["origin_url", "PDF_FLEET_DAILY_ATTEMPTS", "host-tools"]) expect(server).toContain(s);
  });
});
