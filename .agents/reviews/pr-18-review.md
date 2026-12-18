# Code Review: PR #18 — normalize failure signatures so stagnation trips on repeated provider errors

## Metadata

| Field | Value |
|-------|-------|
| **Scope** | PR #18 |
| **PR Number** | 18 |
| **Branch** | fix/stagnation-failure-signature |
| **Base** | main |
| **Author** | techafreshh |
| **Date** | 2026-11-24 |
| **Gate** | high |
| **Recommendation** | APPROVE |

## Summary

Adds `failureSignature()` to `src/tick.ts` and uses it in `autoReviveBlocked`, so the stagnation fuse compares a failure's class and not its per-request ids. Change is small (2 files, +63/-2), scoped to the stated problem, and tested at unit and integration level. No blocking issues.

## Issues Found

### Critical
None

### High Priority
None

### Medium Priority
None

### Suggestions
1. `src/tick.ts` (`failureSignature`, timestamp regex): a timestamp with an offset (`2026-11-04T16:00:57+00:00`) becomes `<ts>+00:00`. Harmless while the offset is constant, but `(?:Z|[+-]\d\d:?\d\d)?` would normalize it fully.
2. `src/tick.ts` (`failureSignature`): only `request_id`/`requestId`, UUIDs, `req_…` and ISO timestamps are stripped. Other volatile ids (e.g. `chatcmpl-…`, `trace-id=…`, durations in "timed out after Ns") still defeat the fuse. Fine for the observed 402/401 case; a one-line comment saying the list is incomplete on purpose would help the next person.
3. `src/tick.ts` (`autoReviveBlocked`): `rs.sigs` in existing `revives.json` files hold old, unnormalized signatures. After deploy, the first comparison per issue won't match, so a stuck issue may get one extra revive round before the fuse trips. Bounded by the daily cap; just worth knowing for the 402 issues (kvstore #19, mdrender #11).
4. `src/tick.ts:1291` / `stuckSummaryComment`: the distinct-signatures list in the GitHub summary now shows `request_id=<id>`. The full `lastError` is still posted, so forensics are intact.

## Issue Count

| Severity | Count | Blocks Merge? |
|----------|-------|---------------|
| Critical | 0 | No |
| High | 0 | No |
| Medium | 0 | No |
| Suggestions | 4 | No |

## Validation Results

| Check | Status |
|-------|--------|
| Type Check (`tsc --noEmit -p .`) | PASS |
| Lint | N/A (no lint script in this repo) |
| Tests (`bun test`) | PASS (621 pass, 0 fail) |

Note: `src/lock.ts` matches `pi-dark-factory` in the cwd, so the suite must run from a path containing that string. In a checkout at `/tmp/pr18`, 16 tests failed for that reason alone; they pass at a correctly named path. I also ran `failureSignature` by hand on bodies with `request_id=`, JSON-style `"request_id":"…"`, `requestId=`, offset timestamps and `null`. It behaves as described, and the offset case is suggestion 1.

## What's Good

- Normalization runs before the 140-char slice, which is the actual fix: the volatile id previously sat inside the compared window.
- The failure class (402 vs 401 vs gate findings) stays distinct, and the test asserts it.
- The unit test uses the real 402 body shape from production; the integration test drives `autoReviveBlocked` through three rounds with changing ids and asserts exactly 2 revives.
- Pure exported function, null-safe, with a doc comment that records the live incident.

## Recommendation

Ready to merge. Optionally address suggestions 1 and 2. Remember the factory checkout only picks this up after merge and pull.

## Audit Trail

| Artifact | Path |
|----------|------|
| Plan | none found |
| Implementation Report | none found |
| This Review | `.agents/reviews/pr-18-review.md` |
