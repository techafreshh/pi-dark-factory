import { describe, expect, test } from "bun:test";
import { parseRepoConfig } from "../src/config";
import { buildPlanPrompt } from "../src/stages/plan";
import { buildImplementPrompt } from "../src/stages/implement";

const cfg = parseRepoConfig({ repo: "acme/app", models: { default: { provider: "x", model: "y" } } }, "t");
const issue = { number: 7, title: "Add export", body: "## Problem\nx", labels: [] as string[] };

describe("buildPlanPrompt siblings (parallel lanes)", () => {
  test("serial prompts carry no sibling section and keep the oldest-first WHY", () => {
    const p = buildPlanPrompt(cfg, issue);
    expect(p).not.toContain("IN FLIGHT IN PARALLEL LANES");
    expect(p).toContain("oldest unclaimed issue");
    expect(buildPlanPrompt(cfg, issue, { siblings: [] })).not.toContain("IN FLIGHT");
  });
  test("parallel prompts list the in-flight siblings and the NO_ACTION escape for covered work", () => {
    const p = buildPlanPrompt(cfg, issue, { siblings: [{ number: 3, title: "Add import" }, { number: 4, title: "Add search" }] });
    expect(p).toContain("## IN FLIGHT IN PARALLEL LANES");
    expect(p).toContain("- #3 Add import");
    expect(p).toContain("- #4 Add search");
    expect(p).toContain("answer NO_ACTION and name it");
    expect(p).not.toContain("oldest unclaimed issue");
  });
});

describe("structure contract in the prompts", () => {
  test("the planner writes a module plan, a structure impact, and the repo's budget", () => {
    const p = buildPlanPrompt(cfg, issue);
    expect(p).toContain("## Module plan");
    expect(p).toContain("## Structure impact");
    expect(p).toContain("fail over 800");
    expect(p).toContain("A file already over the hard cap may shrink or stay flat but must not grow");
    expect(p).toContain("AGENTS.md operating rules");
  });

  test("the implementer is told to check the size before editing and split at a seam", () => {
    const p = buildImplementPrompt(cfg, issue, "PLAN", { attempt: 1, findings: null });
    expect(p).toContain("## Structure budget");
    expect(p).toContain("wc -l <file>");
    expect(p).toContain("New behavior goes in the module that owns it");
    expect(p).toContain("AGENTS.md` operating rules");
    const repair = buildImplementPrompt(cfg, issue, "PLAN", { attempt: 2, findings: "structure: grow" });
    expect(repair).toContain("EXCEPT a structure-gate finding");
  });
});

describe("buildImplementPrompt", () => {
  test("rebasing is allowed only when the findings ask for it", () => {
    const p = buildImplementPrompt(cfg, issue, "PLAN", { attempt: 1, findings: null });
    expect(p).toContain("Do not rewrite history, except a rebase onto origin/main when the findings ask for one.");
    expect(p).toContain("the factory rebases your branch onto it before merging");
  });
});

describe("UI contract in the prompts", () => {
  const uiIssue = { number: 8, title: "Build the library page", body: "## UI\nScreens and navigation", labels: ["ui"] };

  test("the planner gets inlined ui + web-design-guidelines skills, the UI contract and a UI layout section", () => {
    const p = buildPlanPrompt(cfg, uiIssue);
    expect(p).toContain("## REQUIRED SKILLS");
    expect(p).toContain("### SKILL: ui");
    expect(p).toContain("The UI router");
    expect(p).toContain("### SKILL: web-design-guidelines");
    expect(p).toContain("## UI / layout plan");
    expect(p).toContain("docs/UI_LIBRARY.md");
    expect(p).toContain("DESIGN.md");
    expect(p).toContain("PRD-derived");
    expect(p).toContain("@ui-sdk");
    expect(p).toContain("agent-browser screenshots at desktop (1280×720) and mobile (390×844)");
    // non-UI issues stay lean
    expect(buildPlanPrompt(cfg, issue)).not.toContain("## UI / layout plan");
  });

  test("the implementer gets inlined skills, Tailwind/library rules, screenshot verification and visual check", () => {
    const p = buildImplementPrompt(cfg, uiIssue, "PLAN", { attempt: 1, findings: null });
    expect(p).toContain("### SKILL: ui");
    expect(p).toContain("### SKILL: agent-browser");
    expect(p).toContain("## UI / visual contract");
    expect(p).toContain("Tailwind CSS");
    expect(p).toContain("docs/UI_LIBRARY.md");
    expect(p).toContain("DESIGN.md");
    expect(p).toContain("@ui-sdk");
    expect(p).toContain("components.json");
    expect(p).toContain("Visual check:");
    expect(p).toContain("web-design-guidelines");
    // repair exception covers UI/visual gate findings too
    const repair = buildImplementPrompt(cfg, uiIssue, "PLAN", { attempt: 2, findings: "ui: missing tailwind" });
    expect(repair).toContain("EXCEPT a ui/visual-gate finding");
  });

  test("ui.enabled=false removes the UI plan/implement sections", () => {
    const off = parseRepoConfig(
      { repo: "acme/app", models: { default: { provider: "x", model: "y" } }, ui: { enabled: false } },
      "t"
    );
    const plan = buildPlanPrompt(off, uiIssue);
    expect(plan).not.toContain("## UI / layout plan");
    expect(plan).not.toContain("agent-browser screenshots");
    const impl = buildImplementPrompt(off, uiIssue, "PLAN", { attempt: 1, findings: null });
    expect(impl).not.toContain("## UI / visual contract");
    expect(impl).toContain("UI libraries are DISABLED");
  });

  test("quality.enabled=false does not advertise the structure gate", () => {
    const off = parseRepoConfig(
      { repo: "acme/app", models: { default: { provider: "x", model: "y" } }, quality: { enabled: false } },
      "t"
    );
    const plan = buildPlanPrompt(off, issue);
    expect(plan).not.toContain("fail over 800");
    expect(plan).toContain("Structure gate is DISABLED");
    const impl = buildImplementPrompt(off, issue, "PLAN", { attempt: 1, findings: null });
    expect(impl).not.toContain("fail over 800");
    expect(impl).toContain("Structure gate is DISABLED");
  });
});
