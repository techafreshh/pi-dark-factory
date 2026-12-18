# Code Review: PR #41 — structure gate + UI contract and visual review gates

## Metadata

| Field | Value |
|-------|-------|
| **Scope** | PR #41 |
| **PR Number** | 41 |
| **Branch** | feat/structure-and-ui-gates |
| **Base** | main |
| **Author** | techafreshh |
| **Date** | 2026-12-14 |
| **Gate** | high |
| **Recommendation** | NEEDS WORK |

## Summary

The PR adds two deterministic quality layers: a changed-file structure gate with line-budget ratchets (`src/structure.ts`), and a UI quality layer with deterministic skill inlining, a Tailwind/library ledger gate, and a desktop+mobile screenshot/`VISUAL:` review gate (`src/ui-policy.ts`, `src/skill-policy.ts`, `src/stages/verify.ts`, `src/tick.ts`). The design is coherent, well documented and `bun run check` is green (`tsc` clean; 923 pass / 0 fail across 54 files). Three High issues block at the default gate: machine-lane reviewers are given host-only screenshot paths they cannot read, a missing/invalid `VISUAL:` verdict is routed into the implementer's repair loop instead of re-asking the reviewer, and the structure gate fails open on files over `sh`'s 2 MB stdout cap.

## Issues Found

### Critical
None

### High Priority

**H1. Machine-mode review cannot read the screenshots it is told to inspect.**
`src/stages/verify.ts:398-430`, `src/stages/acceptance.ts:775-788`, `src/tick.ts:753-783`, `src/stages/review.ts:124-138`.

The visual gate runs in every lane. In machine modes `captureTour` executes `agent-browser` inside the box but fetches each PNG back to the **host** evidence directory (`acceptance.ts:781-788`), and `verify.ts:398-430` records `dir: evidenceRunDir` (a host path) in `visualHolder.result`. `tick.ts:753-759` passes that host `dir` and shot paths into `buildReviewPrompt`, which prints e.g. `/home/factory/state/repos/<slug>/evidence/verify-…/tour/01-home.png` and tells the reviewer to open it with the read tool (`review.ts:137`). The review stage then runs inside the lap's remote machine via `machine.callStage` (`tick.ts:763-773`); `machine.callStage` only transmits the prompt, system prompt, tools, env and skills (`src/machine.ts:775-806`) — no evidence files. The reviewer therefore cannot see the screenshots (or fails trying to read missing paths) in instabox/boxd/daytona/e2b/instavm/docker-cloud, which is the main execution path this gate targets.

Fix: ship the evidence PNGs into the machine before calling the review stage (per-file base64 via `machine.bash`, decoding to a known in-box path, staying under the 4 MB stdout cap per call; or add a driver file-read/upload helper) and print that in-box path in the prompt instead of the host path. Also resolve `stateDir`/evidence paths to absolute paths before embedding them so relative `--state-dir` values cannot break host/compose reviewers either. Add a tick/verify test with a fake machine that asserts every screenshot path in the review prompt exists inside the box.

**H2. Missing/invalid `VISUAL:` verdict burns an implementation attempt instead of re-asking the reviewer.**
`src/tick.ts:789-823`, `src/stages/review.ts:48-52`.

The review re-ask loop (`tick.ts:789-798`) only retries when `parseVerdict` is `unparseable`. If the reviewer returns `VERDICT: APPROVE` without `VISUAL: PASS` (or with `VISUAL: FAIL`), `tick.ts:812-822` converts the result to REJECT with findings text ("The reviewer APPROVED without the required `VISUAL: PASS` line…") and routes that into the next **implement** attempt. The implementer cannot add a line to the reviewer's output; if the reviewer model consistently omits or mishandles the `VISUAL:` line, the issue burns all attempts and blocks for a review-output formatting failure rather than a code defect. This is especially likely for a UI diff on a non-UI-classified issue (see M2), where the prompt omits the detailed visual-review instruction.

Fix: include the visual-verdict check in the review re-ask loop — when `v.visual` exists, the verdict is APPROVE and `parseVisualVerdict` is not `pass`, re-invoke `callReview` with an explicit reminder (bounded, like `REVIEW_REASKS`) before failing closed; `VISUAL: FAIL` should keep its current reject semantics. Keep the final fail-closed reject only after the re-asks are exhausted, and add a test that exercises the re-ask rather than a second implement attempt.

**H3. Structure gate fails open on files larger than `sh`'s 2 MB stdout cap.**
`src/structure.ts:236-247`, `src/sh.ts:24, 77`.

`lineCountAt` runs `git show <ref>:<path>` through `sh`, whose `OUT_CAP` is 2,000,000 chars and silently stops appending (`if (stdout.length < OUT_CAP) stdout += ...`) while the child still exits 0. The comment at `structure.ts:237-239` claims "a truncated count still fails the gate loudly", but the truncated count is returned as if real. Reproduced with a new 900-line file where each line is 3,000 chars (2.7 MB): `runStructureGate` reported `after: 727` and `pass: true` instead of failing the 800-line new-file cap. Any large-line source file (embedded SQL/JSON/text, minified code not matching the exempt globs) can bypass the ratchet.

Fix: count lines without buffering the whole file in `sh` — e.g. `git -C cwd show ref:path | wc -l` (count is tiny, binary/absent handled via exit status) or use `git cat-file --batch`/`git diff --numstat` with explicit binary detection, and remove the incorrect "fails loudly" assumption. Add a test with a multi-megabyte file whose line count is over the cap.

### Medium Priority

**M1. `isUiPath` classifies backend Next.js API routes under `pages/api/**` as UI.**
`src/ui-policy.ts:40-53`; coverage gap in `test/ui-policy.test.ts:47-56`.

`UI_DIR_RE` includes `pages/` and `UI_CODE_RE` includes `.ts`, so `isUiPath("pages/api/users.ts")` and `isUiPath("src/pages/api/x.ts")` return `true` (verified). Next.js Pages Router API endpoints are backend-only, but they will now trigger the UI contract gate and the visual screenshot gate (plus the tick `VISUAL:` requirement) on unrelated API laps. The test suite covers `app/api/items/route.ts` (false) but not `pages/api`. Fix: treat `api` path segments under a UI root as non-UI (e.g. exclude `/(^|\/)pages\/api\//` or `(^|\/)api\/` before applying the dir rule, while keeping `.tsx/.jsx` files), or require UI file extensions for the `pages/` dir. Add the `pages/api` cases to the test.

**M2. Visual gate trigger and visual-review contract disagree for non-UI-classified issues.**
`src/stages/verify.ts:249-250, 316-317`, `src/stages/review.ts:132-146`, `src/tick.ts:812-823`.

The visual gate is triggered by the **diff** (`paths.some(isUiPath)`), but `buildReviewPrompt` only emits the `## UI / visual review` criteria, UI skills and explicit `VISUAL: PASS` instruction when `isUiIssue(issue)` is true from issue prose/labels. An issue like "Fix filter crash" whose patch touches `web/src/ItemList.tsx` without mentioning UI vocabulary gets the visual gate and the `tick` `VISUAL: PASS` hard gate, but the reviewer receives no UI review criteria or visual-review instruction beyond the generic footer line; it also does not get the `ui`/`web-design-guidelines` skills. Passing `uiTouched` (or the presence of `visual` evidence) into `buildReviewPrompt` and keying the visual-review section/skills on the gate rather than on issue text would make the contract and enforcement agree.

**M3. `ui.enabled=false` is contradicted by the plan/implement prompts, and disabled gates are still advertised.**
`src/stages/implement.ts:65-75, 113`, `src/stages/plan.ts:141-147, 153-157`, `src/runtime-context.ts:61-70, 84-88`, `src/ui-policy.ts:76-89`.

With `ui: { enabled: false }`, `uiContractLines` returns the "UI libraries are DISABLED" line, but `implement.ts:65-75` still appends the `## UI / visual contract` block with unconditional bullets telling the agent to read `docs/UI_LIBRARY.md`/`components.json`, install Tailwind + the approved library, and screenshot routes (verified by building the prompt for a UI issue under `enabled:false`). `plan.ts:141-147` likewise still adds the `## UI / layout plan` section and the agent-browser Validation line. Separately, `buildRuntimeContext` always announces the structure gate (`runtime-context.ts:63-66` even when `quality.enabled=false`) and the UI/visual gates whenever `uiIssue` is true without checking `ui.enforce`/`ui.visual_gate` (`runtime-context.ts:67-70`, with `ui.enabled=false` the only suppression). Agents are told gates will enforce things the config explicitly disabled. Fix: gate each prompt/runtime-context block on `resolveUiPolicy(cfg)`'s `enabled`/`enforce`/`visualGate` and `resolveQuality(cfg).enabled`, and only emit the disabled explanation line when `ui.enabled=false`.

**M4. Slicer prompt hardcodes fleet defaults instead of the repo's `quality`/`ui` policy.**
`src/slicer.ts:2, 50-55, 92-96`, `src/ops.ts:1526`.

`buildSlicerPrompt` receives only `{ parallel, uiEnabled }` and always calls `structureBudgetText(DEFAULT_QUALITY)` plus `uiContractLines({ ui: { enabled: uiEnabled } })`. A repo with custom budgets (e.g. `max_file_lines: 500`) or `quality.enabled:false` / `ui.enforce:false` / `ui.visual_gate:false` slices issues with budget/contract text that disagrees with the actual gate policy — the same config-drift the plan/implement prompts avoid by calling `resolveQuality(cfg)`/`resolveUiPolicy(cfg)`. Fix: pass the effective `quality`/`ui` policy (or full `cfg`) into `buildSlicerPrompt` and derive both blocks from `resolveQuality`/`resolveUiPolicy`; add a test with a custom budget and a disabled gate.

**M5. `quality` config shape is not validated as an object; typos silently default.**
`src/config.ts:229, 380-396`; `src/ops.ts:1669-1676`.

`parseRepoConfig` spreads `...(raw.quality ?? {})` and `validateQuality` only checks fields; unlike `ui`/`discoveries`, `opsSetConfig` has no shape check for `patch.quality`. Reproduced: `quality: "no"`, `quality: 123`, `quality: []` and `quality: null` are all accepted, with `"no"` producing numeric keys (`"0": "n"`, `"1": "o"`) and the rest silently using defaults — so a typo'd `"quality": "false"` looks like an opt-out but leaves the gate ON, contrary to the fail-fast config contract. Fix: require `raw.quality` to be a plain object at parse time (reject strings/arrays/numbers, decide whether `null` means reset) and add the same write-time shape validation in `opsSetConfig`; cover non-object shapes in `test/config.test.ts`.

**M6. Tailwind detection matches a bare substring, and the ledger check matches any "why".**
`src/ui-policy.ts:255, 266`.

The Tailwind detection regex ends with the alternative `tailwindcss` (`/@import…|@tailwind…|tailwindcss|@tailwindcss\//i`), so any occurrence of the word in a candidate stylesheet/HTML/config file — including a comment such as `/* not tailwindcss */` — satisfies the gate without the dependency or directives. The ledger check `/\\bwhy\\b/i` similarly accepts any prose containing "why" rather than the required `Why:` rationale line. This makes the deterministic UI gate trivially bypassable by an agent. Fix: require a real signal (dependency `tailwindcss`/`@tailwindcss/*` in parsed manifests, `@import "tailwindcss"`/`@tailwind` directive, or a valid `tailwind.config.*`/PostCSS config with Tailwind plugin) and match the ledger's explicit `Why:` line; add negative tests for comments and unrelated prose.

### Suggestions

- **S1. Issue-derived route hints can crowd out real routes and include literal placeholders.** `src/ui-policy.ts:129-142`, `src/stages/acceptance.ts:693-708`: `uiRouteHints` returns paths like `/items/:id/read` verbatim, and `tourRoutesFor` adds them before probe paths/readiness/`/` under `screens_max` (default 8). A 404 from a placeholder URL still produces a valid PNG and counts toward the visual gate, and enough hints can push out the readiness path or `/`. Prefer curated/probe/readiness routes first, skip paths containing `:`/`[`/`]` unless a concrete sample is provided, and avoid counting redirects/404s if feasible.
- **S2. Merge-queue re-verify drops `issueInfo`.** `src/tick.ts:1206` calls `runVerify` without `issueInfo`, so the visual gate re-run loses the issue route hints (`verify.ts:332-335`) and captures/posts a different evidence set than the lap that was reviewed. Persist/pass `issueInfo` (or the already-computed routes) to the re-verify call.
- **S3. `parseVisualVerdict` is not anchored to the `## Visual review` section.** `src/stages/review.ts:48-52` matches the first `VISUAL: PASS|FAIL` line anywhere in the review text; an incidental line in prose could satisfy the gate. Require the line under the section heading (or at minimum after it).
- **S4. Monorepo UI manifests/ledger are root-only.** `src/ui-policy.ts:149-156, 262-279`: `manifestPathsFor` covers only a fixed set of roots and `docs/UI_LIBRARY.md`/`components.json` are read only from the repo root. A UI change in `apps/dashboard` or `packages/web` whose `package.json` did not change can fail Tailwind/ledger/components checks even with a complete setup. Discover manifests by walking up from changed UI files / workspace package globs and allow a ledger at the workspace root.

## Issue Count

| Severity | Count | Blocks Merge? |
|----------|-------|---------------|
| Critical | 0 | No |
| High | 3 | Yes |
| Medium | 6 | No (gate=high) |
| Suggestions | 4 | No |

## Validation Results

| Check | Status |
|-------|--------|
| Type Check (`tsc --noEmit -p .`, via `bun run check`) | PASS |
| Lint | N/A (no lint script in this repo) |
| Tests (`bun test`: 923 pass, 0 fail, 54 files, 215.6s) | PASS |

Manual repros confirmed during review: `runStructureGate` passed a 900-line / 2.7 MB new file as 727 lines (H3); `parseRepoConfig` accepted `quality: "no"`/`123`/`[]`/`null` (M5); `isUiPath("pages/api/users.ts")` returned true (M1); `buildImplementPrompt` under `ui.enabled=false` included both the DISABLED line and the "install Tailwind + approved library" bullet (M3).

## What's Good

- The structure gate is cleanly factored: pure `evaluateStructure`/`classifyPath`/`globMatch` units plus a real-git gate, three-dot diff with rename detection, fail-closed on git errors, and a sensible ratchet that cannot freeze legacy god files.
- The UI gate reads git refs rather than the worktree (same truth as the changed gate in every mode), validates image bytes through the existing hardened evidence path, and understands React vs plain-Tailwind lanes.
- Skill selection is deterministic and testable, missing skills degrade safely, and the full SKILL.md bodies are inlined with frontmatter stripped.
- Config defaults, validation, onboarding, templates, dashboard settings allowlist, docs and the `software-engineering` skill were updated together; `docs/code-quality.md` and `docs/ui-quality.md` explain the policy, failure modes and retrofit playbook well.
- Tests are thorough at the unit/git/tick level and all 923 pass with a clean typecheck.

## Recommendation

Fix H1–H3 (add tests for machine-lane screenshot delivery, the review re-ask path, and the large-file line count), and address M2/M3/M4 so the visual review contract and config escape hatches are consistent. M1/M5/M6 are small, targeted fixes. Then re-run `bun run check` and, for live confidence, one host-mode UI lap and one machine-mode UI lap (including a reviewer read of the screenshots).

## Audit Trail

| Artifact | Path |
|----------|------|
| Plan | not found |
| Implementation Report | not found |
| This Review | `.agents/reviews/pr-41-review.md` |
