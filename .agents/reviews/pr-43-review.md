# Code Review: PR #43

## Metadata

| Field | Value |
|-------|-------|
| **Scope** | PR #43 — `feat(onboarding): author AGENTS.md operating manual at onboarding` |
| **PR Number** | 43 |
| **Branch** | `feat/agents-md-onboarding` |
| **Base** | `main` |
| **Author** | techafreshh |
| **Date** | 2026-12-16 |
| **Gate** | high |
| **Recommendation** | NEEDS WORK |

## Summary

The PR adds `src/agents-doc.ts` (a pure `AGENTS.md` validator plus checkout reader), injects the repo operating manual into every plan/implement/review/acceptance brief, exposes lint through `foreman`, `factoryd` (`POST /repos/:slug/agents/lint`) and the `dark-factory` CLI (0.1.8), updates the slicer and the onboarding skill (Stage 2c), and documents the change across the repo. The architecture matches the existing `DESIGN.md` lint path and the tests are thorough, but the section parser has a real logic bug with fenced code blocks that makes the validator both reject valid manuals and accept missing sections.

## Issues Found

### Critical
None.

### High Priority

1. **`parseSections` treats `#` lines inside fenced code blocks as Markdown headings** — `src/agents-doc.ts:44-59`.
   - **What's wrong**: the line loop matches `/^(#{1,4})\s+(.+?)\s*$/` on every line and has no fence tracking. A shell comment like `# install dependencies` inside a ```sh block starts a new "section", truncating the Commands body before the actual commands.
   - **Impact (reproduced)**:
     - A realistic manual whose Commands block begins with `# install dependencies` / `# run the dev server` / `# test` is rejected with `AGENTS.md Commands section is empty` even though `bun install`, `bun run dev` and `bun test` are present. This is exactly the style the shipped `templates/AGENTS.md` models, so an operator filling in the template will hit it.
     - The inverse also holds: a `# Architecture` comment inside any fenced block satisfies the required Architecture section, so a document missing a real Architecture section can pass the required-section check.
   - **How to fix**: track fence state in the loop (`/^\s*(```|~~~)/` toggles), and only parse headings outside a fence. Add tests for both directions (a Commands block with `#` comments passes; a `# Architecture` comment inside a fence does not count as a section).

### Medium Priority
None.

### Suggestions

1. **Test gap: the machine-mode branch of the brief reader is unexercised** — `src/tick.ts:511-515`. The tick test covers host mode only; add a case with a machine-mode config asserting the doc is read from the host source checkout. `test/tick.test.ts`.
2. **Silent read failures** — `src/agents-doc.ts:154-160` (`catch {}`): an unreadable `AGENTS.md` silently falls through to `CLAUDE.md`/`docs/ARCHITECTURE.md`. Consider surfacing a receipt or at least not swallowing non-ENOENT errors. Low impact.
3. **Truncation can cut mid-fence** — `src/agents-doc.ts:130-137`: the capped prompt may end inside a code fence. Appending the closing fence when the head has an odd number of fences would keep the brief well-formed.
4. **`foreman agents --lint` creates `./state`** — `src/foreman.ts:120` runs `stateDirOf` before dispatch, so the "no writes" claim is not literal for the local CLI (the daemon route is truly read-only). This is pre-existing behavior shared with `design --lint`; noting it only because the docs say "no write".

## Issue Count

| Severity | Count | Blocks Merge? |
|----------|-------|---------------|
| Critical | 0 | No |
| High | 1 | Yes |
| Medium | 0 | No |
| Suggestions | 4 | No |

## Validation Results

| Check | Status |
|-------|--------|
| Type Check (`bun run typecheck`) | PASS (0 errors) |
| Tests (`bun test`) | PASS — 978 pass, 0 fail, 3665 expect() calls, 57 files (184s) |

## What's Good

- The validator is a pure function in its own small module, with the I/O reader separated from `evaluateAgentsDoc`; the daemon route reuses it without a model call or writes, mirroring the established `design/lint` pattern across `foreman`, `factoryd` and the CLI.
- Prompt injection keeps the hierarchy explicit: AGENTS.md is repo guidance, while the issue contract and deterministic gates stay authoritative on conflict (implement, plan, review and runtime-context prompts all say so).
- The size budget (12,000 chars) is enforced in the validator, applied again at prompt-build time, and the truncation note tells the agent to read the full file.
- Read precedence (`AGENTS.md` → `CLAUDE.md` → `docs/ARCHITECTURE.md`) keeps legacy repos working, and the slicer change handles both the onboarded and legacy paths.
- Tests are broad for the size of the change: validator accept/reject cases, prompt budget, read precedence, the daemon route (200/422/401), the CLI verb (exit codes, no request on bad args, `--help`), and end-to-end tick injection into all three stage prompts.
- Docs are updated consistently (README, operations, code-quality, design-decisions, development, CLI README, skill references), and the CLI version is bumped everywhere it is referenced.

## Recommendation

Fix the fenced-code handling in `parseSections` (High) with regression tests for both the false-negative and bypass directions; the smaller suggestions can be addressed or deferred. Re-run `bun run check` after the fix.

## Audit Trail

| Artifact | Path |
|----------|------|
| Plan | N/A (none found in the branch) |
| Implementation Report | N/A |
| This Review | `.agents/reviews/pr-43-review.md` |
