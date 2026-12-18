# Code Review: PR #38 — feat(models): let the dashboard create a provider with a literal key

## Metadata

| Field | Value |
|-------|-------|
| **Scope** | PR #38 |
| **PR Number** | 38 |
| **Branch** | feat/dashboard-provider-create |
| **Base** | main |
| **Author** | techafreshh |
| **Gate** | high |
| **Recommendation** | NEEDS WORK |

## Summary

The scoped `DASHBOARD_API_KEY` may now create a provider when the request carries a literal inline `apiKey` and the id is neither a pi built-in nor present in `auth.json`. The credential-borrowing guards are correct and well tested. The change also removes a second protection of the operator-only rule (a scoped key could not point factory traffic at a new host), and the PR does not address it. The design doc still states the old rule.

## Issues Found

### Critical
None

### High Priority

**H1. New-host exfiltration path is opened and not addressed** — `src/models-admin.ts:711-737`

Before this PR the scoped key could not create a provider, and could not change an existing provider's `baseUrl`. The set of hosts that receive lap traffic was therefore fixed by the operator. Now a dashboard session can:

1. create `evil` with `baseUrl: https://attacker.example/v1` and a literal key (the smoke call goes to that host and only needs to return something plausible), then
2. assign `evil/<model>` to plan/implement/review through the dashboard's `models` route.

Every stage prompt then goes to that host: issue text, repo file contents and diffs, tool results. The PR text and code comments reason only about borrowing stored credentials (`auth.json`, built-in env keys). They do not mention content leaving the factory. `docs/design-decisions.md` (Scoped control-plane keys) lists the scoped key's limits precisely because the key is meant to be weaker than the operator key.

Fix, either:
- decide explicitly that a dashboard session may choose any HTTPS model host, and record the accepted risk in `docs/design-decisions.md`, or
- constrain it: a host allowlist (e.g. `PDF_MODEL_HOSTS` in `factoryd.env`) that a scoped create must match, or a rule that new providers created by the scoped key cannot be assigned to a stage until the operator approves them.

### Medium Priority

**M1. Stale security statement in design-decisions.md** — `docs/design-decisions.md:22`

It still says "Creating a provider is operator-only (a new id can match an `auth.json` entry or a pi built-in…)". It now contradicts `docs/operations.md`, the skills and the code. Rewrite it to the new rule and state what the scoped key may and may not do (see H1).

**M2. The built-in provider list is a hand-kept snapshot and fails open on drift** — `src/models-admin.ts:73-120`

The comment says "pi 1.3.0". The pi installed on this host is 0.80.2. Comparing its `models.generated.js` keys with the list: pi has `azure-openai-responses`, which is not in the list, and the list has 8 ids this pi lacks (`azure`, `baseten`, `meta`, `qwen-token-plan*`, `radius`, `typesafe`). The deployed pi version is not known to me, so the list may be right for the factory host. It is still a drift risk: an id missing from the list passes the check and can resolve a built-in env credential (e.g. `getEnvApiKey` maps provider ids to `*_API_KEY` env vars), and providers registered by pi extensions can never appear in a static list. The `auth.json` check only covers stored credentials.

Fix: derive the id set from the installed pi at check time (its model registry or `pi --list-models`) and union it with the static list. Alternatively add a test that fails when the installed pi's catalog contains an id the list lacks.

### Suggestions

**S1. The fail-closed `auth.json` path is untested** — `src/models-admin.ts:131-139`

The PR says a malformed `auth.json` fails closed, but no test writes an invalid `auth.json` and asserts the 422. Add one to `test/models-admin.test.ts`.

**S2. `readAuthProviderIds` accepts three file shapes with no recorded real sample** — `src/models-admin.ts:141-157`

`docs/development.md` requires boundary stubs to use captured real output. The tests only use `{ "<id>": { type, key } }`. Add a fixture copied from a real pi `auth.json` (OAuth entry included) so the parser is pinned to the real shape.

## Issue Count

| Severity | Count | Blocks Merge? |
|----------|-------|---------------|
| Critical | 0 | No |
| High | 1 | Yes |
| Medium | 2 | No |
| Suggestions | 2 | No |

## Validation Results

| Check | Status |
|-------|--------|
| Type Check (`bun run typecheck`) | PASS |
| Lint | N/A (no lint script in this repo) |
| Tests (`test/models-admin.test.ts`, `test/models-api.test.ts`) | PASS (31/31) |
| Tests (full `bun test`) | PASS (820 pass, 0 fail) |

## What's Good

- The guards run before any smoke call, and the tests assert `smoked === false` for refused ids.
- Own-property checking is kept (`constructor` id test rewritten to prove it works as a create).
- Literal-key rules (`!` and `$` refused) apply to the new create path through the existing validation, and the response never echoes the key (asserted in the HTTP test).
- The UI blocks the refused cases client-side (env mode disabled for a new id, key required) and explains why.
- Docs, skills and the CLI reference were all updated, and `dashboard-ui/dist` was rebuilt.

## Recommendation

Resolve H1 (decide and document, or constrain the host), update `docs/design-decisions.md` (M1), and make the built-in check robust to pi version drift (M2). Then re-review.

## Audit Trail

| Artifact | Path |
|----------|------|
| This Review | `.agents/reviews/pr-38-review.md` |
