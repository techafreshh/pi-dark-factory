# Code Review: PR #38, round 2

## Metadata

| Field | Value |
|-------|-------|
| **Scope** | PR #38 (fix commit `17d7cad` on top of `cb24775`) |
| **PR Number** | 38 |
| **Branch** | feat/dashboard-provider-create |
| **Base** | main |
| **Author** | techafreshh |
| **Gate** | high |
| **Recommendation** | APPROVE |

## Summary

Round 1 raised one High (H1), two Medium (M1, M2) and two Suggestions (S1, S2). All five are addressed. H1 is resolved by a documented accepted risk plus an optional enforcement knob (`PDF_MODEL_HOSTS`). The remaining notes are Low and do not block.

## Round 1 findings

| ID | Status | Evidence |
|----|--------|----------|
| H1 new-host exfiltration | Resolved by decision | `docs/design-decisions.md` now states the rule and the accepted risk. `PDF_MODEL_HOSTS` (exact host or leading-dot suffix) constrains a scoped create and leaves the operator key unrestricted. Parsing uses `new URL().hostname`, so a `user@host` URL cannot spoof the host, and an unparseable URL fails closed. `test/models-admin.test.ts` covers exact match, suffix match, rejection and the operator bypass. |
| M1 stale design doc | Resolved | The Scoped control-plane keys paragraph now describes creation, the `--list-models` check and the host decision. |
| M2 built-in list drift | Resolved | `azure-openai-responses` added. New `piAvailableProviderIds()` runs `pi --list-models` and refuses an id pi already reports. I checked the parser against pi 0.80.2's `cli/list-models.js`: the header is `provider  model  context ...` and the first column is the provider id, so the parse is correct. The probe fails open when pi is missing or errors, and the static list and `auth.json` check remain. |
| S1 malformed auth.json | Resolved | New test asserts a 422 and `smoked === false`. |
| S2 real auth.json shape | Resolved | `test/fixtures/auth.json` with one OAuth and one `api_key` entry. `readAuthProviderIds` was simplified to pi's `Record<providerId, object>` shape and fails closed on a non-object top level. |

## New issues

### Critical
None

### High Priority
None

### Medium Priority
None

### Suggestions

**S3. The probe test uses a hand-written pi output** — `test/models-admin.test.ts` (fake `pi --list-models`). It prints `provider  model\nzz-envkey  some-model`. That matches pi's source, but `docs/development.md` asks for captured real output. Paste a real `pi --list-models` table (with the `context`, `max-out`, `thinking` and `images` columns) into the fake.

**S4. The probe runs while the models lock is held** — `src/models-admin.ts` (`piAvailableProviderIds`, called inside `opsModelUpsert`). It can take up to 10 s and blocks other model-admin writes. Rare and bounded, so acceptable. Moving the call before taking the lock would avoid it.

**S5. The probe fails open silently** — if pi is missing or times out, nothing is logged, so an operator can't tell the dynamic guard is off. Log one line when the probe returns a non-zero code or times out.

## Issue Count

| Severity | Count | Blocks Merge? |
|----------|-------|---------------|
| Critical | 0 | No |
| High | 0 | No |
| Medium | 0 | No |
| Suggestions | 3 | No |

## Validation Results

| Check | Status |
|-------|--------|
| Type Check (`bun run typecheck`) | PASS |
| Lint | N/A (no lint script) |
| Tests (`models-admin`, `models-api`) | PASS (34/34) |
| Tests (full `bun test`) | PASS (823 pass, 0 fail) |

## What's Good

- The decision on H1 is written down with its rationale, and the enforcement option ships with docs in `operations.md`, the skills and `docker/.env.example`.
- The simplified `auth.json` reader is stricter than before, with a real-shape fixture.
- The UI warns that stage traffic goes to the base URL.

## Recommendation

Ready to merge. The Suggestions can be follow-ups.

## Audit Trail

| Artifact | Path |
|----------|------|
| Round 1 | `.agents/reviews/pr-38-review.md` |
| This Review | `.agents/reviews/pr-38-review-round2.md` |
