# Code Review: PR #29 — round 2

## Metadata

| Field | Value |
|-------|-------|
| **Scope** | PR #29, fix commit 3047bfc on top of f6e53fe |
| **PR Number** | 29 |
| **Branch** | feature/per-repo-secrets |
| **Base** | main |
| **Author** | techafreshh |
| **Date** | 2026-12-06 |
| **Gate** | high |
| **Recommendation** | APPROVE |

## Status of round-1 findings

| Finding | Status | Evidence |
|---------|--------|----------|
| High 1: box e2e suite ignored the secrets prefix | Fixed | `acceptance.ts:428` now runs `fullCmd`. Two new tests in `test/machine-scenario.test.ts` assert the exports precede the runner command, and that the script is unchanged when there are no secrets. |
| Medium 1: quote round-trip corruption | Fixed | `writeRepoSecrets` stores the validated original text instead of a re-render. `test/secrets.test.ts` extended. |
| Medium 2: runtime-plumbing names accepted | Fixed | `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `PWD`, `ENV`, `BASH_ENV`, `NODE_OPTIONS` and the `PDF_`/`PI_`/`GIT_`/`LD_` prefixes are rejected in the file and in `config.json`. Test added in `test/config.test.ts`. |
| Medium 3: no redaction in transcripts | Documented, not fixed | `docs/operations.md` now states that agent stages can echo secrets into session JSONLs and receipts, and recommends scoped, revocable credentials. Accepted as a documented limitation. |
| Suggestion 1: dashboard parser mismatch | Fixed | The dashboard strips one pair of quotes, so `K=""` counts as missing, matching the tick gate. |
| Suggestion 2: readJson comment | Fixed | |
| Suggestion 3: reconcile delay on a secret gate | Documented in `lap-lifecycle.md` | |
| Suggestion 4: checkout-path requirement for tests | Documented in `development.md` | |

## New issues

### Critical / High / Medium
None

### Suggestions

1. The `GIT_` and `LD_` prefixes are broad. A legitimate product credential such as `GIT_LFS_TOKEN` is now refused with the "delivered by the factory itself" message, which is misleading for those names. Either narrow the prefixes or word the error for runtime-plumbing names separately. Low impact: the operator can rename the variable in the product.
2. The dashboard still carries its own copy of the parse. The copy now matches, but a future change to `parseLine` can drift from it again.

## Validation Results

| Check | Status |
|-------|--------|
| Type Check | PASS (0 errors) |
| Lint | N/A |
| Tests | PASS (746 pass / 0 fail, 48 files) |

## Recommendation

Ready to merge. The two suggestions are optional.
