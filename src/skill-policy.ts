import { availableSkillNames, renderSkillsBlock } from "./skills";
import { isUiIssue, resolveUiPolicy } from "./ui-policy";
import type { RepoConfig, StageName } from "./types";

/**
 * Deterministic skill selection for stage prompts.
 *
 * Pi's native skill discovery only advertises a catalog; the model decides
 * whether to open a SKILL.md. The factory now inlines the skills whose
 * trigger matches the issue/stage so the contract cannot be ignored:
 *
 *   - UI issues: ui + web-design-guidelines (+ agent-browser, transitions-dev)
 *   - README/docs presentability issues: create-readme
 *   - probe/scenario work and probe-gate repair rounds: scenario-harness
 *   - acceptance / [prd-gap] planning: prd-acceptance (+ agent-browser)
 *   - code stages: software-engineering when shipped
 *
 * Unknown/missing skills are skipped, so a slim test skills tree still works.
 */
export interface SkillIssue {
  title: string;
  body?: string;
  labels?: string[];
  number?: number;
}

export interface SkillPolicyOpts {
  /** repair-round findings (implement) — probe-gate failures trigger scenario-harness */
  findings?: string | null;
  /** the diff touched frontend files even though the issue prose did not
   *  classify as UI (verify's UI/visual gate is the source of truth) */
  uiTouched?: boolean;
}

export function requiredSkillNames(
  cfg: Pick<RepoConfig, "ui">,
  issue: SkillIssue,
  stage: StageName,
  opts: SkillPolicyOpts = {}
): string[] {
  const names: string[] = [];
  const policy = resolveUiPolicy(cfg);
  const text = `${issue.title}\n${issue.body ?? ""}`;
  const uiIssue = policy.enabled && (isUiIssue(issue) || !!opts.uiTouched);

  if (uiIssue) {
    names.push("ui", "web-design-guidelines");
    if (stage === "implement" || stage === "review") names.push("agent-browser");
    if (/\b(transition|transitions|animation|animate|motion|dropdown|modal|dialog|badge|success check|error shake)\b/i.test(text))
      names.push("transitions-dev");
  }

  if (
    (stage === "plan" || stage === "implement") &&
    /\b(readme|read-me|quickstart|presentable|repo presentation|documentation)\b/i.test(text)
  )
    names.push("create-readme");

  if (
    (stage === "implement" && !!opts.findings && /\[(runtime|holdout)\]/i.test(opts.findings)) ||
    ((stage === "plan" || stage === "implement") &&
      /\b(scenario|runtime\.json|holdout\.json|probe|health endpoint)\b/i.test(text))
  )
    names.push("scenario-harness");

  if (stage === "acceptance") {
    names.push("prd-acceptance", "agent-browser");
  } else if (
    stage === "plan" &&
    ((issue.labels ?? []).some((l) => /prd-gap/i.test(l)) || /\[prd-gap\]/i.test(issue.title))
  ) {
    names.push("prd-acceptance");
  }

  if (stage !== "acceptance" && availableSkillNames().includes("software-engineering")) names.push("software-engineering");

  const available = new Set(availableSkillNames());
  return [...new Set(names)].filter((n) => available.has(n));
}

export function renderRequiredSkills(
  cfg: Pick<RepoConfig, "ui">,
  issue: SkillIssue,
  stage: StageName,
  opts: SkillPolicyOpts = {}
): string {
  return renderSkillsBlock(requiredSkillNames(cfg, issue, stage, opts));
}
