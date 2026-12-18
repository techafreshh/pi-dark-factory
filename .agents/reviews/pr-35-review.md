# Code Review: PR #35 feat(dashboard): Models/Secrets/Actions/Settings control plane

## Metadata

| Field | Value |
|-------|-------|
| **Scope** | PR #35 |
| **PR Number** | 35 |
| **Branch** | feat/dashboard-control-plane |
| **Base** | main (head d0d71b4, merge-base 7149977 = current main) |
| **Author** | techafreshh |
| **Date** | 2026-12-09 |
| **Gate** | high |
| **Recommendation** | NEEDS WORK |

## Summary

Adds the dashboard proxy layer (CSRF guard, scoped `DASHBOARD_API_KEY`), the Models/Assignments, Secrets, Settings pages and per-project Actions. The proxy and its engine-side scoping are sound and the tests are green. The Assignments form cannot clear a stage's thinking level or fallback chain: it reports "saved" and the old values stay.

## Issues Found

### Critical
None

### High Priority

1. **Assignments cannot clear `thinking` or `fallback`; the save reports success.**
   `dashboard-ui/src/components/models/assignments.tsx` (`save`, ~lines 88-104) omits `thinking` when "provider default" is selected and omits `fallback` when the field is empty. `opsSetConfig` deep-merges the patch (`src/ops.ts:1577-1582`: objects merge key by key, arrays and null replace), so an omitted key keeps its stored value. The UI then toasts "assignments saved", and the next reload shows the old value again.
   Fix: send `thinking: null` when cleared (verified safe: the roster check and `baseSpec` are both falsy-guarded on thinking) and `fallback: []` when emptied (arrays replace). Add a test through the real `opsSetConfig`/`deepMerge`, not the stubbed daemon.
   Related: a stage override with no thinking inherits `models.default.thinking` at runtime (`resolveModels` spreads default under the stage), so "provider default" on an override is not literally "no thinking". Reword the label, e.g. "inherit".

### Medium Priority

2. **A refused unblock shows "HTTP 409" instead of the guard message.**
   `src/factoryd.ts` answers a refused unblock with `409` and body `{dropped:false, refused, note}` (no `error` key). `ProjectActions.act` in `dashboard-ui/src/pages/projects.tsx` throws `j?.error ?? "HTTP 409"`, so the live-lap guard text ("a lap may be LIVE… re-run with force") never reaches the user. Fall back to `j?.note` and test the 409 path.

3. **Editing a provider rewrites `thinkingLevelMap` from a 3-preset guess.**
   `dashboard-ui/src/pages/models.tsx` (`draftFor`, `save`) drops the real map and rebuilds it from `presetFor` (first model only, derived from the supported/unsupported lists). The roster view (`src/models-admin.ts:174`) does not return the map, so a custom mapping (e.g. `high: "xhigh"`) is silently replaced when any other field is edited. Either keep the raw map in `extra` (have the roster read return it) or leave `thinkingLevelMap` out of the body unless the user changes the preset.

### Suggestions

- PR description is stale: it says scenario saves and a "validated config editor" with scenario writes, but the final code is lint-only for scenarios and a safe-subset settings write (`pages/config.tsx` says so). Update the description.
- `bin/dashboard.ts` `actionMutation`: `Number(parsed.issue)` accepts `null`/`true`/`0`/fractions. Require a positive integer.
- `route()` sends every non-GET method under `/api/models/` to `modelMutation` (HEAD/OPTIONS included). Restrict to POST/DELETE.
- Config editor sends the full settings subtree as a deep-merge patch. Deleting a key in the textarea does nothing (needs `null`). The help text mentions `null`; consider a diff-only patch.
- Acceptance and security actions are synchronous (documented in the PR notes). `idleTimeout: 255` is Bun's cap, but Caddy/Authelia timeouts in front can still cut a long walk. Consider the async-with-poll shape when this is next touched.

## Issue Count

| Severity | Count | Blocks Merge? |
|----------|-------|---------------|
| Critical | 0 | No |
| High | 1 | Yes |
| Medium | 2 | No (gate=high) |
| Suggestions | 5 | No |

## Validation Results

| Check | Status |
|-------|--------|
| Type Check (`bun run typecheck`, root) | PASS |
| Lint | N/A (no lint script) |
| Tests (`bun test`: 814 pass, 0 fail; dashboard.test.ts 35 pass) | PASS |
| `dashboard-ui/dist` matches source (index.html asset names, lint-only scenario text present, no PUT) | PASS |

Run from `/tmp/pi-dark-factory-pr-35` (path contains `pi-dark-factory`, per docs/development.md). The dashboard-ui `tsc`/Vite build was not re-run here.

## What's Good

- Mutations stay in the daemon: the dashboard holds a scoped key and never writes a file or reads a secret value.
- The scope is enforced on both sides. `factoryd` allows only the control-plane routes for the dashboard key, restricts settings to an allowlist, drops `origin_url`, and allows scenario lint only.
- `sameOrigin` handles `Origin: null`, Sec-Fetch-Site and forwarded host. Every mutation path calls it, with body-size caps.
- The Secrets page is write-only: password inputs, blank keeps, removal toggles.
- Provider edits preserve unknown model fields through `extra`.

## Recommendation

Fix the Assignments clearing bug (High) with a test through the real merge. Fix the unblock 409 message and the `thinkingLevelMap` rewrite if cheap. Then merge.

## Audit Trail

| Artifact | Path |
|----------|------|
| This Review | `.agents/reviews/pr-35-review.md` |
