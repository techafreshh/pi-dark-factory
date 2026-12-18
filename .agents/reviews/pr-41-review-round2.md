# Code Review: PR #41 — structure gate + UI contract and visual review gates (Round 2)

## Metadata

| Field | Value |
|-------|-------|
| **Scope** | PR #41 (round 2, after fix commit `ed27afa`) |
| **PR Number** | 41 |
| **Branch** | feat/structure-and-ui-gates |
| **Base** | main |
| **Author** | techafreshh |
| **Date** | 2026-12-14 |
| **Gate** | high |
| **Recommendation** | APPROVE |

## Summary

Re-reviewed the fix commit `ed27afa` against the round-1 findings. All three High issues are functionally fixed and covered by tests: machine-lane screenshots are shipped into the lap box before review, missing `VISUAL:` verdicts trigger a bounded reviewer re-ask, and the structure gate no longer goes through `sh`'s 2 MB stdout buffer. Validation is green (`tsc` clean; **933 pass / 0 fail**, 54 files). No Critical/High issues remain; four Medium follow-ups are noted below, none blocking at the default gate.

## Issues Found

### Critical
None

### High Priority
None — round-1 H1, H2 and H3 verified fixed:
- **H1** `shipVisualEvidence` (`src/tick.ts:56-98`, `788-798`) uploads each PNG into `/tmp/pdf-review-evidence/<issue>` and `buildReviewPrompt` prints the in-box paths; host/compose evidence dirs are resolved absolute. Tested in `test/tick.test.ts` with a fake machine.
- **H2** The review loop re-asks on `APPROVE` without `VISUAL: PASS` (`src/tick.ts:845-866`) instead of burning an implement attempt; the tick test asserts one implement call and two review calls, with the correction appended to the second prompt.
- **H3** `lineCountAt` streams through `awk` inside the pipe (`src/structure.ts:244-252`); the 900-line / ~2.7 MB regression test now reports 900 and fails the cap.

### Medium Priority

**M1. Screenshot transport failures burn an attempt instead of deferring as infra.**
`src/tick.ts:788-797`; compare the lap-level `InfraUnavailableError` deferral at `src/tick.ts:1099-1111`.

`shipVisualEvidence` is documented as failing on a transport error ("missing/oversized/failed shot is an infra error"), but the caller catches every error and executes `continue outer`, which consumes the attempt and lets the issue block after the cap. A `machine.bash` transport failure (or a driver throwing `InfraUnavailableError`) is swallowed here before the lap-level handler can drop the claim and preserve the attempt budget. Fix: let `InfraUnavailableError` propagate (or classify with `isInfraTransportText` and rethrow as `InfraUnavailableError`) out of this catch so the existing deferral path runs; keep only genuine local validation errors on the attempt path.

**M2. Disabled gates are still advertised in the plan/implement prompts and `uiContractLines`.**
`src/stages/plan.ts:115-118`, `src/stages/implement.ts:64-70`, `src/ui-policy.ts:88-93`.

The round-1 fix removed the UI blocks when `ui.enabled=false` and gated the runtime context, but:
- With `quality: { enabled: false }`, `buildPlanPrompt` still emits `"STRUCTURE (the verify gate enforces this):"` plus `fail over 800 ...` and `buildImplementPrompt` still emits `"## Structure budget (the verify gate enforces it)"` plus the same budget lines (`structureBudgetLines` ignores `enabled`). Verified by prompt inspection.
- With `ui: { enforce: false, visual_gate: false }` (enabled true), `uiContractLines` still returns `"verify enforces this on UI diffs: the ui gate requires Tailwind ... and the visual gate captures desktop + 390×844 screenshots for review."` (`ui-policy.ts:92`).

Fix: wrap the plan/implement structure blocks in `resolveQuality(cfg).enabled` (emit a disabled note or omit); make `uiContractLines` reflect `resolveUiPolicy(cfg).enforce` / `.visualGate` in the enforcement sentence rather than assuming both are on. The slicer has the same disabled header wording (`slicer.ts:92`), minor.

**M3. Structure gate no longer skips binary files with code extensions.**
`src/structure.ts:244-252`.

The old `lineCountAt` returned `null` when `git show` output contained a NUL byte; the streaming rewrite removed binary detection entirely. Reproduced: a binary file named `src/blob.ts` (4 KB of NUL/control bytes) was counted as 901 lines and failed the new-file cap, whereas `docs/code-quality.md` promises "binary / absent path: skipped, never guessed". Real source files are unaffected, but a committed binary with a code extension (or test/fixture path not covered by the exempt globs) now fails the gate. Fix: retain binary detection — e.g. use `git diff --numstat` (binary entries show `-\t-`) alongside the diff entries, or inspect the blob head for NUL bytes before counting; add a test with a binary code-extension path.

**M4. `parseVisualVerdict` still accepts a line outside `## Visual review` when no section exists.**
`src/stages/review.ts:46-56`.

The comment and test claim a stray `VISUAL: PASS` in prose cannot satisfy the gate, but `const scope = section ?? text` falls back to the whole review when the heading is absent. Reproduced: `parseVisualVerdict("VERDICT: APPROVE\nVISUAL: PASS\nlooks fine")` returns `"pass"`, while the test only covers a stray line when a `## Visual review` heading is also present. The re-ask loop then skips the correction prompt too (`reviewReaskReason` sees `"pass"`). Fix: require the section when the visual gate applies (`const scope = section ?? ""`), or explicitly document/update the contract; if requiring it, accept heading levels `##`/`###` and add the no-section test.

### Suggestions

- **S1 (residual of round-1 M6).** `src/ui-policy.ts:135, 273-279`: the config-file branch matches bare `/\btailwindcss\b/i`, so a comment in `postcss.config.js` or `tailwind.config.js` still satisfies the Tailwind check; require a real plugin/package reference or parse the config. The stylesheet directive fix and `Why:` ledger fix are good.
- **S2 (author's declared follow-up).** Monorepo manifest/ledger discovery (`ui-policy.ts:149-156, 282-299`) remains root/fixed-root only as noted in the response.
- **S3.** `shipVisualEvidence` uses `existsSync` + `readFileSync` (`src/tick.ts:82-84`) rather than the evidence module's `readRegularFile`; host evidence is factory-generated, but reusing the regular-file/symlink-safe helper keeps the boundary consistent.
- **S4.** `runUiGate`'s `TAILWIND_CONFIG_RE` includes `vite.config.ts`, which may contain a Tailwind plugin import (`@tailwindcss/vite`) caught by the regex; that is fine — explicitly keep the `vite.config.ts` candidate working if the bare-word check is tightened.

## Issue Count

| Severity | Count | Blocks Merge? |
|----------|-------|---------------|
| Critical | 0 | No |
| High | 0 | No |
| Medium | 4 | No (gate=high) |
| Suggestions | 4 | No |

## Validation Results

| Check | Status |
|-------|--------|
| Type Check (`tsc --noEmit -p .`, via `bun run check`) | PASS |
| Lint | N/A (no lint script in this repo) |
| Tests (`bun test`: 933 pass, 0 fail, 54 files, 210.5s) | PASS |

Manual checks: `parseVisualVerdict` no-section case returns `pass` (M4); `quality.enabled=false` plan/implement prompts still contain structure budget gate lines (M2); `ui.enforce=false, visual_gate=false` `uiContractLines` still claims both gates enforce (M2); binary `src/blob.ts` was counted as 901 lines and failed (M3).

## What's Good

- All round-1 Highs are closed with targeted tests: machine screenshot shipping, reviewer re-ask loop (asserting implement calls stay at one), multi-MB line counting, and non-UI-classified UI diffs receiving the visual review contract.
- The visual-evidence upload is bounded per file (`MAX_BOX_IMAGE_BYTES`) and refuses to silently fall back to host paths when shipping fails.
- `isUiPath` now excludes `pages/api/**` and `app/api/**` backend routes while keeping `.tsx/.jsx` components there UI; `UI_ROUTE_HINTS` placeholders are filtered and hints moved after curated/probe/readiness routes; `issueInfo` now flows through the merge-queue re-verify.
- Config `quality` shape validation, null reset, slicer policy propagation, Tailwind directive/ledger-Why tightening, and runtime-context disabled-gate handling are all covered by new tests.
- Full suite green with clean typecheck.

## Recommendation

Approved at the default `high` gate. M1–M4 are non-blocking follow-ups worth doing in a small cleanup commit (M1 and M3 are the most worthwhile: preserve infra deferral on screenshot upload errors and restore binary skipping in the structure gate). The author's declared S4 monorepo follow-up remains open.

## Audit Trail

| Artifact | Path |
|----------|------|
| Round-1 Review | `.agents/reviews/pr-41-review.md` |
| Plan | not found |
| Implementation Report | not found |
| This Review | `.agents/reviews/pr-41-review-round2.md` |
