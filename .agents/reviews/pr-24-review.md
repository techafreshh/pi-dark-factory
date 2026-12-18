# Code Review: PR #24 fix(ci): fail closed when a CI-configured repo reports no checks

## Metadata

| Field | Value |
|-------|-------|
| **Scope** | PR #24 |
| **PR Number** | 24 |
| **Branch** | fix/ci-gate-fail-closed |
| **Base** | main |
| **Author** | techafreshh |
| **Date** | see commit |
| **Gate** | high |
| **Recommendation** | APPROVE |

## Summary

`waitChecks` with `["*"]` no longer concludes "no CI" from an empty rollup. It asks `gh.workflowCount()`: zero workflows passes at once, one or more waits `merge.ci_grace_seconds` (default 600) and then fails the lap. An unreadable workflow list also fails closed. The change is small, consistent with the repo's fail-closed rule, and well tested. No blocking issues.

## Issues Found

### Critical
None

### High Priority
None

### Medium Priority
1. **Disabled workflows count as CI** (`src/gh.ts` `workflowCount`, ~l.249). `GET /actions/workflows` `total_count` includes disabled workflows (the interface comment says so). A repo whose only workflows are disabled will never report a check-run and now fails every lap until the grace expires, with no automatic recovery. Fix: count only workflows with `state == "active"` (e.g. `--jq '[.workflows[] | select(.state=="active")] | length'`), or document `required_checks: []` as the escape hatch in the failure detail (already mentioned) and in the fleet notes.
2. **Workflows that cannot fire on a PR still gate** (same function). A repo with only `push`/`schedule`/`workflow_dispatch` workflows has a permanently empty PR rollup and now fails closed. The PR description acknowledges this for decision-cortex. Consider logging the workflow count/triggers in the receipt so the operator sees why, or accept as intended.

### Suggestions
1. `verify.ts:161` wiring of `cfg.merge.ci_grace_seconds * 1000` into `graceMs` has no test; the `waitChecks` tests pass `graceMs` directly. A small `runVerify` test with `ci_grace_seconds: 0` would pin it.
2. `workflowCountCache` lives on the `Gh` instance for good. If a long-lived instance outlives a PR that adds the repo's first workflow, a cached `0` keeps passing. Check the `Gh` lifetime (per tick is fine).
3. A repo whose PR itself introduces the first workflow reads `0` from the default branch and passes ungated. Same as before; worth noting in docs.

## Issue Count

| Severity | Count | Blocks Merge? |
|----------|-------|---------------|
| Critical | 0 | No |
| High | 0 | No |
| Medium | 2 | No (gate=high) |
| Suggestions | 3 | No |

## Validation Results

| Check | Status |
|-------|--------|
| Type Check (`bun run typecheck`) | PASS |
| Lint | N/A (none configured) |
| Tests (`bun test`) | PASS, 680 pass / 0 fail |

## What's Good

- Fail-closed on every ambiguous path (no check-runs, unreadable workflow list); grace is capped by the overall check budget.
- Config validated 0-3600 and integer; onboard, template, types, docs all updated together.
- Tests cover each branch with injectable `graceMs`/`pollMs`; all `GhApi` fakes updated.
- Failure of a transient `workflowCount` read is retried per poll and not cached.

## Recommendation

Ready to merge. Consider the disabled-workflow filter (Medium 1) before rolling out to the fleet, since it affects the 26 strict repos.

## Audit Trail

| Artifact | Path |
|----------|------|
| This Review | `.agents/reviews/pr-24-review.md` |
