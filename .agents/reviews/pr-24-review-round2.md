# Code Review: PR #24 (round 2, commit 8b8f810)

## Metadata

| Field | Value |
|-------|-------|
| **Scope** | PR #24, follow-up commit `8b8f810` since round 1 (`ed79322`) |
| **PR Number** | 24 |
| **Branch** | fix/ci-gate-fail-closed |
| **Base** | main |
| **Gate** | high |
| **Recommendation** | APPROVE |

## Round 1 findings

| Finding | Status |
|---------|--------|
| Medium 1: disabled workflows counted as CI | Fixed. `activeWorkflowCount` counts only `state == "active"`; a malformed list throws, so the gate still fails closed. |
| Medium 2: workflows that never fire on a PR | Accepted. Failure detail now says to make a workflow run on `pull_request` or set `required_checks: []`. |
| Suggestion 1: no test for `ci_grace_seconds` wiring | Fixed. New tick test sets `ci_grace_seconds = 0` with one workflow and asserts the lap blocks, nothing merges, and `last_error` has "no checks were reported". |
| Suggestion 3: first-workflow PR is ungated | Documented in `lap-lifecycle.md` and `design-decisions.md`. |
| Suggestion 2: `workflowCountCache` lifetime | Not addressed; harmless if `Gh` is per tick. |

## New issues

### Critical / High / Medium
None

### Suggestions
1. `Gh.workflowCount` calls `gh api .../actions/workflows` without `--paginate`. It returns the first 30 workflows, so a repo with 30+ workflows whose first page is all disabled would read as 0 active. Very unlikely; `--paginate` with `--jq '.workflows[]'` would remove it.

## Validation

| Check | Status |
|-------|--------|
| Type Check | PASS |
| Tests | PASS, 683 pass / 0 fail |

## Recommendation

Ready to merge. Remember the deploy step: pull plus a `pi-factoryd` restart, and fix decision-cortex's PR triggers first.
