# Code Review: PR #28 docs(skills): split dark-factory into router + references, add mode policy

## Metadata

| Field | Value |
|-------|-------|
| **Scope** | PR #28 |
| **PR Number** | 28 |
| **Branch** | docs/skill-split-mode-policy |
| **Base** | main |
| **Author** | techafreshh |
| **Date** | 2026-12-06 |
| **Gate** | high |
| **Recommendation** | APPROVE |

## Summary

Docs-only PR. It splits the 482-line `dark-factory` skill into a 141-line router plus five
references, adds an `env.mode` decision table and policy, and notes in the setup skill that
`onboard` writes `env.mode: "host"`. I found no blocking issues. The factual claims I checked
against `src/` and `docs/` hold, and nothing from the old skill was lost.

## Issues Found

### Critical
None

### High Priority
None

### Medium Priority
None

### Suggestions

1. **The policy depends on knowing which platform keys exist, but nothing says how to find out.**
   `.agents/skills/dark-factory/SKILL.md:131` says "If a machine-platform key is available,
   prefer a machine mode". The remote agent never sees `factoryd.env`. The only signal it has is
   `doctor`, which prints which platforms `shared-base` resolves to (`SKILL.md:68-70`). Add one
   sentence: "`doctor` shows which platforms have a baked `shared-base`; a platform that is
   missing there either has no key or no base yet, so ask the operator."

2. **`instavm` says "only after the gating smoke" without a pointer.**
   `SKILL.md:133`. The smoke is defined in `docs/execution-modes.md` ("Gating smoke", line 267)
   and is operator-run. Link it, or say the agent should hand it to the operator.

3. **`templates/config.example.json:18` already sets `"mode": "instabox"`.**
   The router now says `onboard` writes `host` and that the agent must choose deliberately.
   Someone who copies the template unedited will pick `instabox` without making that choice.
   `onboarding.md:39-40` does say "pick `env.mode`", so this is only a wording risk.

4. **`onboarding.md:83` is a single long line.**
   The `instabox` bullet is not wrapped like its neighbours. Cosmetic.

## Issue Count

| Severity | Count | Blocks Merge? |
|----------|-------|---------------|
| Critical | 0 | No |
| High | 0 | No |
| Medium | 0 | No |
| Suggestions | 4 | No |

## Validation Results

| Check | Status |
|-------|--------|
| Type Check | PASS (`bun run check`, tsc clean) |
| Lint | N/A (no lint script in this repo) |
| Tests | PASS (701 pass, 0 fail, 47 files) |
| `git diff --check` | PASS |
| Relative links and template paths | PASS |

CI: `gh pr checks` reports no checks on this branch.

## Facts verified against the code and docs

- `src/ops.ts:249` writes `env.mode: "host"`, as the router and setup skill now state.
- `limits.daily_attempts` is 60 by default, and 10 for docker-cloud (`src/config.ts:25,264`).
  `ttl_minutes` defaults to 120 (`src/config.ts:101`).
- `compose` is unavailable on the Docker install (`docs/docker.md:89`).
- Concurrency caps and egress claims for instabox, boxd, daytona, e2b and instavm match
  `docs/execution-modes.md`.
- Every `[..](..)` link inside the skill resolves. The four template files exist.
  `.kiro/skills/dark-factory` is a symlink to the skill directory, so the split reaches it.
- Nothing else in the repo links to a section anchor of the old `SKILL.md`.
- Old-skill content check: the "where stages run" table is replaced by the mode table, with
  the machine name pattern kept in `operations.md` and the compose/host detail kept in
  `onboarding.md`. The other old sections map one to one to the new files.

## What's Good

- The router carries only what every task needs (rules, connect, mechanics, mode choice).
  Each reference is loaded for one task.
- The mode table puts "needs" and "watch out" next to "choose when", with the real keys and
  scopes. The policy text matches the table.
- The default-`host` pitfall is documented in the router, onboarding Stage 2 and the setup
  skill's Phase 7, so an agent reaches it from any entry point.
- The PR description lists exactly what was validated and flags the follow-up (a fail-closed
  sentinel for an unchosen mode).

## Recommendation

Ready to merge. The suggestions are optional wording improvements.

## Audit Trail

| Artifact | Path |
|----------|------|
| Plan | none found |
| Implementation Report | none found |
| This Review | `.agents/reviews/pr-28-review.md` |
