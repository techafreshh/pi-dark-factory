# Code Review: PR #42

## Metadata

| Field | Value |
|-------|-------|
| **Scope** | PR #42 — feat(ui): onboarding DESIGN.md baseline and @ui-sdk behavior layer |
| **PR Number** | 42 |
| **Branch** | feat/onboarding-design-baseline |
| **Base** | main |
| **Author** | techafreshh |
| **Date** | 2026-12-15 |
| **Gate** | high (default) |
| **Recommendation** | APPROVE |

## Summary

This PR adds the repo-owned `DESIGN.md` contract: a shared validator (`src/design.ts`, also enforcing the UI gate in verify), a PRD-driven drafter exposed through `foreman design`, `dark-factory design`, `POST /repos/:slug/design` and `/design/lint`, a template, and the `@ui-sdk/*` additive behavior-layer rules. It also extracts the slicer's streaming chat transport into `src/modelchat.ts` and threads `DESIGN.md` through the slicer, plan, implement, review, acceptance and runtime-context prompts.

The shape is right: one `evaluateDesignDoc` drives the drafter's retry loop, the `--lint` verb and the deterministic gate, so the model cannot drift from the rules verify enforces. Tests are thorough (new `test/design.test.ts`, gate cases for DESIGN.md and @ui-sdk, CLI and daemon route tests), docs and skills are updated consistently, and the daemon route is operator-key only with the existing slug validation. No Critical or High issues found.

## Issues Found

### Critical

None.

### High Priority

None.

### Medium Priority

1. **`src/modelchat.ts:67` — provider API key is passed on curl's argv.**
   `-H "authorization: Bearer ${provider.apiKey}"` puts the key in the process command line, readable via `/proc/<pid>/cmdline` by any local user for the life of the request (up to 15 minutes). The request body is correctly written to a temp file to stay off argv; the key should get the same treatment (e.g. a `curl --config` file with `header = "authorization: Bearer …"`, 600, removed in `finally`). This is moved code from the slicer, not a new regression, but it now lives in a shared transport and is worth fixing here.

2. **`src/modelchat.ts:40-67` — `$ENV` / `!command` apiKey references are sent verbatim.**
   `models.json` entries may hold `"$NAME"` (the dashboard writes `apiKeyEnv` that way; pi resolves it at load time) or `!command`. The transport reads the raw string and sends `Bearer $NAME`, which fails with a 401 that looks like a bad key. Resolve `$NAME` from `process.env` (and either support `!command` or fail with a clear error naming the provider) before building the header. Same pre-existing slicer behavior, now shared by the design drafter.

3. **`src/ui-policy.ts:407-424` — the `@ui-sdk` gate does not enforce React 19+.**
   The docs, the `ui` skill and the review prompt all state `@ui-sdk/*` is for React 19+ repos only, but the gate only checks exact pins and a ledger record. React's version is already in `depVersions`; add a check (`react` major >= 19, or a clear failure naming the installed version) so the documented rule is mechanically enforced instead of trusting the agent to follow the skill.

### Suggestions

1. **`src/ops.ts:14`** — `resolveModels` is now an unused import after the transport extraction. Remove it (the project does not enable `noUnusedLocals`, so tsc won't catch it).
2. **`src/modelchat.ts:59-74`** — when `sh()` throws (timeout/kill), the `raw-*.sse` file is never removed because the cleanup `finally` is entered only after the call returns. Wrap the whole call in a try/finally, and include curl's stderr (currently discarded) in the `curl exited N` error so failures are diagnosable.
3. **`src/design.ts` (`evaluateDesignDoc`)** — the placeholder scan runs on the raw text, including HTML comments, while section bodies have comments stripped. A complete document that keeps a `<!-- TODO: ... -->` guidance comment is rejected as a placeholder. Strip comments before the placeholder/length checks for consistency with `parseSections`.
4. **`src/ui-policy.ts:159-163`** — `hasUiSdkLedgerRecord` matches any heading mentioning `ui-sdk` plus a `Why:` line later in that section, including an example entry inside a fenced code block. Requiring the heading outside a fence (or checking that the section is not inside ```) would make the ledger check less spoofable.
5. **`src/design.ts:239` (`opsDesignDraft`)** — it does not consult `cfg.ui?.enabled`; the onboarding docs say `ui.enabled=false` repos skip the baseline. An explicit verb call is the operator's choice, so this may be intentional, but a warning in the response would keep the docs and the mechanism aligned.

## Issue Count

| Severity | Count | Blocks Merge? |
|----------|-------|---------------|
| Critical | 0 | No |
| High | 0 | No |
| Medium | 3 | No (gate=high) |
| Suggestions | 5 | No |

## Validation Results

| Check | Status |
|-------|--------|
| Type Check (`bun run typecheck`) | PASS |
| Lint | N/A (no lint script in the repo) |
| Tests (`bun test`) | PASS — 960 pass, 0 fail, 3554 expect() calls, 55 files |

## What's Good

- One validator shared by drafter, lint and gate: the model's output is judged by exactly the rules verify later enforces.
- The retry loop feeds the concrete validation issues back to the model instead of re-asking blindly.
- The daemon routes stay operator-key only (scoped dashboard key gets 403), reuse the existing `SAFE_SLUG` path check, and map "not onboarded" to 404.
- Good test coverage: pure validator cases, retry budget, empty-PRD short circuit, CLI `--out`/`--lint`/missing-arg paths, daemon auth and body-shape cases, plus full-lap fixtures updated with a real DESIGN.md.
- Docs, skills and templates are updated together with the code, and the `@ui-sdk` rules are consistent across ui-quality.md, the ui skill and the prompts.
- Extracting `modelchat.ts` removes ~50 duplicated lines from `ops.ts` without changing the slicer's behavior.

## Recommendation

Not blocking under the default gate. Before or shortly after merge, fix the three Medium items (key off argv, resolve `$ENV` apiKeys, enforce React 19+ for `@ui-sdk`); the suggestions are optional cleanup. Ready to merge as-is.

## Audit Trail

| Artifact | Path |
|----------|------|
| Plan | N/A |
| Implementation Report | N/A |
| This Review | `.agents/reviews/pr-42-review.md` |
