# Code Review: PR #34 (round 4)

## Metadata

| Field | Value |
|-------|-------|
| **Scope** | PR #34, delta `2b2b762..b9e0667` plus re-check of the scoped-key claims |
| **PR Number** | 34 |
| **Branch** | feat/engine-model-secrets-cost |
| **Base** | main |
| **Author** | techafreshh |
| **Date** | 2026-12-09 |
| **Gate** | high |
| **Recommendation** | NEEDS WORK |

## Summary

The round-3 High is fixed correctly. I checked the literal-key rule against pi's own parser (`dist/core/resolve-config-value.js`): `!` is only special at the start of a value and `$` is the only interpolation character, so rejecting a leading `!` or any `$` covers every form. One path to a stored credential remains, and it does not need an existing provider.

## Round-3 findings

| Finding | Status |
|---------|--------|
| Inline `apiKey` `!command` / `$VAR` for the scoped key | Fixed. Non-operator callers get literal inline keys only, a preserved operator-set `!cmd` or non-allowlisted `$VAR` key blocks the edit, and `providerKeyRef` passes only an exact allowlisted `$NAME`. Two tests cover it. |
| `baseUrl` change on an existing provider could carry an `auth.json` credential | Fixed for existing providers. A scoped key can no longer change their `baseUrl`. The new provider-id case below is not covered. |

## Issues Found

### Critical
None

### High Priority

1. **A scoped key can create a provider whose id matches a stored credential and receive that credential.**
   pi resolves credentials as CLI flag, then `auth.json`, then environment, then `models.json` (`docs/providers.md`). The upsert only restricts `baseUrl` when the provider already exists in `models.json` (`existing && baseUrlChanged`). A new provider id that matches an `auth.json` entry, or a pi built-in provider such as `anthropic`, has no `existing` and passes. The smoke child gets a copy of `auth.json`.
   Reproduced against the PR head with `operator: false`, a local capture server, and a sandbox `auth.json` containing `{"anthropic": {"type": "api_key", "key": "SENTINEL-AUTHJSON-CRED"}}`. Request: new provider `anthropic`, `baseUrl` of the capture server (an `http://127.0.0.1` URL, which `validateBaseUrl` allows), `api: "anthropic-messages"`, literal `apiKey: "dummy-literal"`. The server received four requests with `x-api-key: SENTINEL-AUTHJSON-CRED`, not the dummy key. The upsert was refused only because the capture server answered 500. An attacker host over https that answers 200 passes the smoke, and the provider is written. After that, any repo whose config routes to `anthropic` sends its credentials to that host on every lap.
   This is the same exposure as round 1 finding 2 (key to an attacker host), through the id instead of the `baseUrl`.
   **Fix (simplest first):**
   - Make creating a provider operator-only. The dashboard keeps editing models and smoking existing providers, and the first-binding rule for `apiKeyEnv` already treats new bindings this way.
   - Or, for a scoped key, refuse any new provider id that is present in `auth.json` or is a pi built-in id, and do not copy `auth.json` into the smoke home for a candidate that adds or retargets a provider.
   Add a test with an `auth.json` fixture: scoped upsert of a new provider whose id is in `auth.json` returns 422 and the capture server sees no request.

### Medium Priority
None

### Suggestions

- A literal inline key containing `$` (some providers issue such keys) is now rejected for the scoped key with a message that points to `apiKeyEnv`. Fine for now; keep the message since it is the only hint the dashboard user gets.
- `validateBaseUrl` allows plain `http` to any private or loopback host, which is what makes the capture-server reproduction work. Not a defect given the key-router use case, but it means an `http://127.0.0.1` provider never needs a certificate or a real attacker host to be tested.

## Issue Count

| Severity | Count | Blocks Merge? |
|----------|-------|---------------|
| Critical | 0 | No |
| High | 1 | Yes |
| Medium | 0 | No |
| Suggestions | 2 | No |

## Validation Results

| Check | Status |
|-------|--------|
| Type Check (`tsc --noEmit`, via `bun run check`) | PASS |
| Lint | N/A (repo has none) |
| Tests | PASS: 804 pass, 0 fail |

The reproduction ran against a sandbox `models.json` and `auth.json` under `/tmp` with a local capture server. All of it, and the worktree, was removed.

## What's Good

- The fix reads the real parser rather than guessing which value forms are dangerous, and the tests cover both the new write and the preserved-value cases.
- Each round has closed its findings at the validation layer, and the design-decisions paragraph stays accurate about what the scoped key can do.
- The remaining gap is narrow: one more rule in `validateProviderPatch`.

## Recommendation

Close the new-provider-id path and add the `auth.json` fixture test. After that I found nothing else that lets the scoped key reach a credential or run code on the host.

## Audit Trail

| Artifact | Path |
|----------|------|
| Round 1 | `.agents/reviews/pr-34-review.md` |
| Round 2 | `.agents/reviews/pr-34-review-round2.md` |
| Round 3 | `.agents/reviews/pr-34-review-round3.md` |
| This Review | `.agents/reviews/pr-34-review-round4.md` |
