# Code Review (round 2): PR #35 feat(dashboard): Models/Secrets/Actions/Settings control plane

## Metadata

| Field | Value |
|-------|-------|
| **Scope** | PR #35, commit 19d8966 (`fix(review)`) on top of d0d71b4 |
| **PR Number** | 35 |
| **Branch** | feat/dashboard-control-plane |
| **Base** | main |
| **Author** | techafreshh |
| **Date** | 2026-12-09 |
| **Gate** | high |
| **Recommendation** | APPROVE |

## Summary

The round 1 High and both Mediums are fixed, each with a test. No new High or Critical issues. One new Medium (Assignments now pins inherited fields) and two Low notes, none blocking at the default gate.

## Round 1 findings

| # | Finding | Status |
|---|---------|--------|
| 1 (High) | Assignments could not clear `thinking`/`fallback` | Fixed. Override rows now show the effective (default-merged) values and send `thinking: null` / `fallback: []`. `test/ops.test.ts` clears both through the real `opsSetConfig` deep merge and re-reads the file. |
| 2 (Medium) | Refused unblock showed "HTTP 409" | Fixed. `actionError()` falls back to `note`. The proxy also requires a positive integer `issue` (null, true, 0, -1, 1.5, "7" all return 422). Both tested. |
| 3 (Medium) | Provider edit rewrote `thinkingLevelMap` from presets | Fixed. The roster read returns the raw map, the form keeps it in `extra`, and rewrites it only when the preset select changes (`thinkingDirty`). A custom `{high: "xhigh"}` round-trips (tested in `models-admin.test.ts`). |
| Suggestions | HEAD/OPTIONS reached the model handler; settings deletions did not stick | Fixed. Only POST/DELETE reach `modelMutation`. `settingsDiff` sends `null` for deleted keys and omits unchanged subtrees (tested). |

## Issues Found

### Critical
None

### High Priority
None

### Medium Priority

1. **Saving Assignments pins every override's inherited fields.**
   `dashboard-ui/src/components/models/assignments.tsx` (`rowsFor`, `save`). An override such as `{model: "x"}` is now displayed as `{...default, ...override}` and `save` writes `provider`, `model`, `thinking` and `fallback` for every overriding stage, even if the user only edited a different stage. After one save the override no longer inherits later changes to `models.default` (provider, thinking, fallback), and the config silently grows. Suggest sending only fields that differ from the loaded entry, plus explicit `null`/`[]` for a cleared field, or at least noting the pinning in the form text.

### Suggestions

- Deleting a settings key that has a default (e.g. `limits.daily_attempts`) now sends `null`. `loadRepoConfig` rejects it (`src/config.ts:285-288`: null is not undefined and not an integer), so the save fails with a clear message, nothing is written, but there is no way to reset to the default from the editor. Consider omitting defaulted keys from the delete case or documenting it.
- When `models.default` is `{}` (the onboarding default, `src/config.ts:193,298`), the default row shows `roster[0]` and the first save writes it. Show an "unset" state or block saving the default row until the user picks one.

## Issue Count

| Severity | Count | Blocks Merge? |
|----------|-------|---------------|
| Critical | 0 | No |
| High | 0 | No |
| Medium | 1 | No (gate=high) |
| Suggestions | 2 | No |

## Validation Results

| Check | Status |
|-------|--------|
| Type Check (`bun run typecheck`) | PASS |
| Lint | N/A (no lint script) |
| Tests (`bun test`: 819 pass, 0 fail) | PASS |
| `dashboard-ui/dist` matches source (`index-BlzQLi42.js` referenced by index.html, old asset removed) | PASS |

The dashboard-ui `tsc`/Vite build was not re-run here.

## What's Good

- Each fix comes with a test that exercises the real behavior (real `opsSetConfig` merge, real roster read), not a stub.
- `settingsDiff` is small, pure and covered, including the allowlist boundary.
- The raw `thinkingLevelMap` exposure adds no secret surface and keeps a conservative guard for non-string values.

## Recommendation

Ready to merge at the default gate. The Medium (pinning) is worth a follow-up or a quick fix first.

## Audit Trail

| Artifact | Path |
|----------|------|
| Round 1 | `.agents/reviews/pr-35-review.md` |
| This Review | `.agents/reviews/pr-35-review-round2.md` |
