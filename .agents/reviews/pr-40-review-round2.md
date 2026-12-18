# Code Review: PR #40 — screenshot evidence in PRs and e2e on by default (Round 2)

## Metadata

| Field | Value |
|-------|-------|
| **Scope** | PR #40 |
| **PR Number** | 40 |
| **Branch** | feat/e2e-evidence |
| **Base** | main |
| **Author** | techafreshh |
| **Date** | 2026-12-11 |
| **Gate** | high |
| **Recommendation** | APPROVE |

## Summary

Round 2 review after commit `032aad7` ("fix(acceptance): harden evidence reads and box image transport"). All High issues from round 1 are resolved. The symlink-following vulnerability is fixed with `lstat` + `O_NOFOLLOW` + `fstat` and magic-byte checks at every read. The 4 MB stdout cap issue is fixed by switching from one tar frame to per-file fetches (size-checked, 2 MB cap per file). Publishing moved out of the product window with a 60s deadline. Host paths no longer appear in PR comments. The upgrade path for the default flip is documented. Five new tests cover symlink refusal, non-image rejection, tar member validation and hung uploads. `bun run check` is green: 879 pass, 0 fail, tsc clean.

## Issues Found

### Critical
None

### High Priority
None

### Medium Priority
None

### Suggestions

**S1. `parseE2eRunOutput` signature and callers still reference the removed `artifactsTar` field.**
`src/stages/acceptance.ts:258`, `acceptance.ts:261-290`. The return type declares `artifactsTar: Uint8Array | null`, the parser initializes it and conditionally decodes it, and the return statement includes it, but no caller reads it after line 590 was deleted. The dead code is harmless (never executed after H2's fix) but the signature lies to callers. Remove `artifactsTar` from the return type, the parser body and the return statement.

**S2. `extractTarBytes` is imported in `src/evidence.ts` and `test/evidence.test.ts` but never called after the per-file fetch.**
The tar path is gone (H2 fix), but the function and its test remain. Either remove it or add a comment explaining it's kept for a future bulk-artifact lane.

**S3. Consider logging one receipt per repo on first tick after the e2e default flip.**
`docs/acceptance.md` now documents the upgrade path ("A repo onboarded earlier whose stored config has no explicit `acceptance.e2e` key starts enforcing its suite on the next tick"), but the operator sees no alert. A one-time "e2e gate is now ON by default for this repo (suite exists; patch `{\"acceptance\":{\"e2e\":false}}` to opt out)" receipt on first post-flip tick would surface the change without code.

**S4. `fetchBoxFile` and `fetchBoxArtifacts` are added but not tested.**
They replace the tar path that H2 removed. The test suite still uses the tar-based path (the removed frame is mocked in test fixtures). Add a test that exercises the per-file box fetch, or at least stub `fetchBoxFile` in the box-lane suite test.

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
| Type Check (`tsc --noEmit`, via `bun run check`) | PASS |
| Lint | N/A (no lint script) |
| Tests (`bun test`: 879 pass, 0 fail, 52 files, +5 new evidence tests) | PASS |

## What Changed Since Round 1

**H1 (symlink exfiltration) — FIXED**
- `readRegularFile` uses `lstat`, `O_NOFOLLOW`, `fstat` and size checks.
- `imageTypeOf` checks PNG/JPEG/WebP magic bytes.
- `collectArtifacts`, `captureTour`, `publishEvidence` all call `readRegularFile` and `imageTypeOf`.
- `extractTarBytes` lists tar members first and refuses non-regular types, then `sanitizeTree` sweeps for symlinks/devices.
- Tests added: symlink artifact refused, non-image bytes named `.png` refused, tar with symlink member refused.

**H2 (4 MB stdout cap truncates images) — FIXED**
- The single stdout tar frame (`PDFE2EARTIFACTSBEGIN` / `PDFE2EARTIFACTSEND`) is removed from `e2eRunCommand`.
- Box artifacts: `fetchBoxFile` reads one file per call (size-checked, refuses symlinks in-box, 2 MB cap so base64 stays under 4 MB). `fetchBoxArtifacts` calls it per reported screenshot.
- Box tour: same per-file fetch in `captureTour` box branch, replacing the tar pack.
- The artifact frame sat before `PDFE2ELOGBEGIN`, so its removal also ensures the log tail is never truncated by a large image stream.

**M1 (publishing inside the product window) — FIXED**
- Evidence collection (suite + tour) still runs inside the `afterProbes` callback (the product must be up for screenshots).
- `finalizeEvidence` and `pruneEvidence` run there too (cheap, local I/O).
- `publishEvidence` moved to after the scenario loop (line 361 in `src/stages/verify.ts`), with a 60s deadline and 20s per-file timeout.

**M2 (default flip upgrade path) — DOCUMENTED**
- `docs/acceptance.md` now explains: "The e2e gate is on by default since 2026-12-11. A repo onboarded earlier whose stored config has no explicit `acceptance.e2e` key starts enforcing its suite on the next tick; set `{\"acceptance\":{\"e2e\":false}}` to opt out."

**Other fixes from round 1 suggestions:**
- Host filesystem paths removed from PR comments: `renderEvidence` prints only the run id, not `e.dir`.
- Error fence changed from ``` to ```` and backticks in `t.error` are stripped.
- `wait_for` values starting with `-` are now ignored (rejected as `undefined`).
- Unredacted screenshot warning and TTL mentioned in `docs/acceptance.md`.

## What's Good

- Every H1/H2/M1 fix is surgical: the evidence pipeline's contract (best-effort, never a gate) is unchanged, and the new tests prove the defenses work.
- The per-file fetch strategy (H2) is the right choice over chunking or in-box re-encoding: simpler, bounded per call, and testable.
- Publishing deadline + per-file timeout (M1) keeps a slow bucket from wedging laps.
- The 5 new tests directly address the round-1 findings: symlink refusal, magic-byte checks, tar member validation, hung upload deadline.
- Code deletion: the tar frame is gone, so the attack surface is smaller.

## Recommendation

**APPROVE.** All blocking issues are resolved. The four suggestions are polish, not defects. S1 (dead `artifactsTar` reference) and S2 (unused `extractTarBytes`) can be cleaned up in a follow-on or left as-is. S3 (one-time receipt for the default flip) and S4 (box fetch test) are nice-to-haves.

## Audit Trail

| Artifact | Path |
|----------|------|
| Round 1 Review | `.agents/reviews/pr-40-review.md` |
| This Review | `.agents/reviews/pr-40-review-round2.md` |
