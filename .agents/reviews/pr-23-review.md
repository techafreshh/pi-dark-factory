# Code Review: PR #23

## Metadata

| Field | Value |
|-------|-------|
| **Scope** | PR #23, fix: scope post-merge extras to the security scan; correct lap-step docs |
| **PR Number** | 23 |
| **Branch** | fix/postmerge-extras-drift |
| **Base** | main |
| **Author** | techafreshh |
| **Date** | 2026-11-18 |
| **Gate** | high |
| **Recommendation** | APPROVE |

## Summary

Small cleanup (3 files, +14/-12). Both post-merge call sites in `src/tick.ts` (serial block, `landViaQueue`) now call `runPostMergeExtras` only when `acceptance.security` is on. The function body already ignored `acceptance.e2e`, so behavior is unchanged. The comments in `tick.ts` and `postmerge.ts` and the intro of `docs/lap-lifecycle.md` now match the code.

## Issues Found

### Critical
None

### High Priority
None

### Medium Priority
None

### Suggestions
- `README.md:155`: the docs table still says "the six stages of one lap". The PR reworded `docs/lap-lifecycle.md` to "six steps" (three model-call stages, three deterministic), so this row now disagrees with the doc it links to. Suggest "the six steps of one lap".
- `src/postmerge.ts:35`: `runPostMergeExtras` now holds a single `if (cfg.acceptance?.security)` branch, and both callers repeat the same guard. That is harmless defense in depth. The function could drop its own guard later, but leave it as is, since `atDrain` callers and tests may rely on it.

## Issue Count

| Severity | Count | Blocks Merge? |
|----------|-------|---------------|
| Critical | 0 | No |
| High | 0 | No |
| Medium | 0 | No |
| Suggestions | 2 | No |

## Validation Results

| Check | Status |
|-------|--------|
| Type Check | PASS (`tsc --noEmit -p .`, 0 errors) |
| Lint | N/A (no lint script in this repo) |
| Tests | PASS (`bun test`: 670 pass, 0 fail, 46 files) |

## What's Good

- Claims in the PR body check out. The e2e suite is a verify gate (`src/stages/verify.ts:168`), `runPostMergeExtras` has only the two call sites that were changed, and no code path left depends on `acceptance.e2e` post-merge.
- Behavior-preserving. The old guard only added a no-op call that returned `""`.
- The new lap-lifecycle intro is accurate: intake, verify and merge are deterministic; plan, implement and review are model stages.
- The existing test `runPostMergeExtras — e2e moved into the verify gate` (`test/acceptance.test.ts:929`) already covers the contract.

## Recommendation

Ready to merge. Optionally fix the README table row in this PR.

## Audit Trail

| Artifact | Path |
|----------|------|
| Plan | N/A |
| Implementation Report | N/A |
| This Review | `.agents/reviews/pr-23-review.md` |
