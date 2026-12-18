# Code Review: PR #32 feat(operator): onboarding interview, status truth and 409 idle verbs

## Metadata

| Field | Value |
|-------|-------|
| **Scope** | PR #32 |
| **PR Number** | 32 |
| **Branch** | feat/onboarding-and-operator-state |
| **Base** | main |
| **Author** | techafreshh |
| **Date** | 2026-12-07 |
| **Gate** | high |
| **Recommendation** | APPROVE |

## Summary

The PR adds `RepoBusyError` (mapped to HTTP 409 in factoryd), puts `scenario --test` under the repo lock, adds `merge_queue` to `opsStatus`, shows queue, slot and scheduler data in the CLI `status` and `doctor`, allows `ui` in the config patch allowlist, and rewrites the onboarding skill docs. The code matches existing patterns and the field names the CLI reads match `MergeQueueRow`, `PoolStatus` and `OpsStatus`. `bun run check` passes (typecheck clean, 757 tests, 0 fail). There are no Critical or High findings. Two Medium findings concern claims that are broader than what the code does.

## Issues Found

### Critical
None

### High Priority
None

### Medium Priority

1. **`merge_queue` in status does not include "every open one" as its comment says.** `src/ops.ts:170-180`.
   The query is `ORDER BY id DESC LIMIT 100`, so an open turn (waiting/rebasing/reverifying/merging) that sits behind 100 newer rows is dropped, and the CLI filters to open turns afterwards. The code comment says "recent turns + every open one", and `references/cli.md` says JSON status carries "the full `merge_queue` history". Neither is true.
   Fix: select the open rows plus the recent window, e.g.
   `SELECT * FROM merge_queue WHERE state NOT IN ('merged','bounced') OR id IN (SELECT id FROM merge_queue [WHERE repo = ?] ORDER BY id DESC LIMIT 100) ORDER BY id`.
   Also change the cli.md wording to "recent 100 turns plus every open one". Add a test with more than 100 terminal rows and one older open row.

2. **`doctor` reports the scheduler as healthy without checking it.** `cli/bin/dark-factory.js` (new `scheduler:` line in `formatDoctor`).
   When `scheduler_minutes` is null it prints `✔ scheduler: systemd timer (pi-factory.timer)`, but nothing in `/health` shows that a timer exists or is active. A daemon with no scheduler and no timer (a possible Docker misconfiguration) gets a green check. That undercuts the PR's "truthful status" goal.
   Fix: use `⚠`/neutral wording such as `scheduler: not in daemon (expects systemd timer pi-factory.timer; not verifiable from here)`. Alternatively, have `/health` report whether the timer is active.

### Suggestions

1. `src/factoryd.ts` (bake route, ~line 271): the new `RepoBusyError` branch is dead code. `spawnRepoBake` never throws it, and it already returns `{started:false}`, which maps to 409 (`src/bakejobs.ts:283`). Remove the branch, or make `spawnRepoBake` throw it so there is one 409 path.
2. `cli/bin/dark-factory.js` (`cmdScenario`): against an older daemon, `resp.mode` is undefined, so a machine-mode repo prints "host VPS worktree" without the warning. This is harmless, but print the mode only when it is present.
3. `test/ops.test.ts` ("takes the repo lock"): the test relies on the test process counting as a factory process, which depends on the checkout path containing `pi-dark-factory`. This is already documented in `docs/development.md`. A comment on the test would save the next reviewer time.
4. `.agents/reviews/pr-18…pr-29-*.md` are untracked in the working tree and are not part of this PR. Commit or ignore them separately.

## Issue Count

| Severity | Count | Blocks Merge? |
|----------|-------|---------------|
| Critical | 0 | No |
| High | 0 | No |
| Medium | 2 | No (gate=high) |
| Suggestions | 4 | No |

## Validation Results

| Check | Status |
|-------|--------|
| Type Check | PASS (`tsc --noEmit`, via `bun run check`) |
| Lint | N/A (no lint script in this repo) |
| Tests | PASS (757 pass, 0 fail, 48 files) |

## What's Good

- `RepoBusyError` is a typed error and is caught with `instanceof` in factoryd, so there is no message-regex matching.
- `scenario --test` shares the repo lock with ticks, prove-gates, acceptance and security-scan. `lockAcquire` also refuses a second in-process caller (own pid counts as a live factory), so concurrent HTTP requests get 409.
- The `ui` patch validation matches the existing `discoveries.auto_file` validation, with the field named in the error.
- The template additions (`discoveries`, `ui`) match `DEFAULTS` in `src/config.ts`, so they surface decisions without changing behavior.
- The tests cover the new 409 mapping, the merge queue in `/status`, the lock on the bench, and the doc contracts. The per-mode `env` table is pinned by a test.

## Recommendation

Ready to merge at gate=high. Fix Medium 1 and 2 first if you want the "truthful status" claim to hold exactly. Both are small.

## Audit Trail

| Artifact | Path |
|----------|------|
| Plan | N/A |
| Implementation Report | N/A |
| This Review | `.agents/reviews/pr-32-review.md` |
