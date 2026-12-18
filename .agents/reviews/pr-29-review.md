# Code Review: PR #29 — feat(secrets): per-repo product secrets injected into laps

## Metadata

| Field | Value |
|-------|-------|
| **Scope** | PR #29 (51 files, +1115 / −46) |
| **PR Number** | 29 |
| **Branch** | feature/per-repo-secrets |
| **Base** | main |
| **Author** | techafreshh |
| **Date** | 2026-12-06 |
| **Gate** | high |
| **Recommendation** | NEEDS WORK |

## Summary

Adds a per-repo secret store: names declared in `config.json`, values in a 600-mode `state/repos/<slug>/secrets.env`, injected per stage spawn through agentEnv, compose `-e` flags, the machine env file and an in-box scenario prefix. The design is sound and the read paths carry names only. One injection channel is dead code (the in-box e2e suite never receives the secrets), and the write path can silently corrupt values that contain quotes.

## Issues Found

### Critical
None

### High Priority

1. **In-box e2e suite never receives the secrets (dead variable).** `src/stages/acceptance.ts:420-425`.
   `fullCmd` is built (`secretsExports + "\n" + cmd`) but the box lane still runs `opts.machineBash!(cmd, …)`. `secretsExports` is passed from `verify.ts:195` and `acceptance.ts:530`, so the PR description's "box suite lane" claim does not hold. A product-dependent e2e suite fails in the box for lack of its keys. No test covers it (`grep secretsExports test/` is empty).
   Fix: call `opts.machineBash!(fullCmd, …)`. Add a test in `test/acceptance.test.ts` or `test/machine-scenario.test.ts` that asserts the script handed to `machineBash` contains the `export KEY=` line when `lane: "box"`, and does not for `lane: "host"`.

### Medium Priority

1. **Quote normalization corrupts values on upload.** `src/secrets.ts:127-129` (`writeRepoSecrets`) vs `parseLine`.
   `parseLine` strips one pair of surrounding quotes. The writer then writes the already-stripped value unquoted, and every later read strips again. Reproduced: input `B='"quoted"'` parses to `"quoted"`, is stored as `B="quoted"`, and is read back as `quoted`. A JSON-ish or pre-quoted credential loses its quotes after the first write, with no error. The comment says normalization makes "the next read parse the same values", which is false for this case.
   Fix: store the original line text (validated), or write values in a form the reader round-trips (for example always wrap in quotes and escape). Add a round-trip test: `readRepoSecrets(write(parse(x))) == parse(x)` for values starting and ending with quotes.

2. **Secret names that override the factory's own plumbing are accepted.** `src/secrets.ts:44-55`.
   The reserved list covers the factory's keys and `PDF_*`, but `PATH`, `HOME`, `NODE_OPTIONS`, `LD_PRELOAD`, `BASH_ENV`, `PI_BIN` and similar are valid names. In agentEnv the overlay comes after the allowlist loop, so it wins. In `buildMachineEnvFile` it is emitted after `PI_BIN` and the `pass_env` exports, so it wins there too. One typo or a hostile upload breaks every lap, or changes what code runs in the stage.
   Fix: reject (or at least warn on) a small denylist: `PATH`, `HOME`, `USER`, `SHELL`, `PWD`, `LD_*`, `BASH_ENV`, `ENV`, `NODE_OPTIONS`, `PI_*`, `GIT_*`. Check it in both `parseLine` and `config.ts`.

3. **Secret values are not redacted from agent transcripts, session logs or the dashboard.**
   Agents run with the credentials in their environment. An `env`, `printenv`, a failed command echoing a URL or token, or a commit message can put a value into `pi` JSON output, which `sessionlog.ts` and the dashboard session view then store and serve. The repo already redacts the GH token in bake logs (`ops.ts:850`, `basebake.ts:596`), so there is a precedent. The PR's claim "values never leave through a read path" covers only the secrets endpoints.
   Fix: on the session-log and receipt write path, replace each known value (length ≥ 8) with `***NAME***`. Alternatively, state in `docs/operations.md` that agent stages can echo secrets and that they should use scoped, revocable credentials.

### Suggestions

1. `bin/dashboard.ts:109-114` re-implements the file parse with a looser regex. `K=""` counts as set there but as missing in `secretsStatus` (quotes are stripped before the empty check). Reuse `readRepoSecrets` (it has no heavy imports) so the badge and the tick gate agree.
2. `src/factoryd.ts:334`: `readJson` swallows a parse failure into `{}`, so a malformed POST returns the "body must be {content…}" 422. That is acceptable. A short comment would help, since the secrets route is the first one that must never echo the body.
3. `tickRepo`/`tickBody` return before reconcile when a secret is missing. Merged-but-unbooked PRs are therefore not closed out until the secret is added. This is probably fine, and worth one line in `docs/lap-lifecycle.md`.
4. Test hygiene: the suite fails 22 tests when the checkout path does not contain `pi-dark-factory` (`src/lock.ts` matches the cwd). That is not caused by this PR. It is easy to hit in a `/tmp` worktree and is worth documenting in `docs/development.md`.

## Issue Count

| Severity | Count | Blocks Merge? |
|----------|-------|---------------|
| Critical | 0 | No |
| High | 1 | Yes |
| Medium | 3 | No (gate=high) |
| Suggestions | 4 | No |

## Validation Results

Run on the PR head in a worktree whose path contains `pi-dark-factory`.

| Check | Status |
|-------|--------|
| Type Check (`tsc --noEmit`) | PASS (0 errors) |
| Lint | N/A (no lint script) |
| Tests (`bun test`) | PASS (741 pass / 0 fail, 48 files) |

Main in the same checkout: 701 pass / 0 fail. The PR adds 40 tests. Green tests do not exercise the in-box e2e secrets path (High 1).

## What's Good

- The names-in-config, values-in-600-file split keeps product secrets out of `factoryd.env`, backups and snapshots.
- The write is atomic (tmp + rename + explicit chmod), and the strict parse rejects the whole upload on any bad line.
- The lenient read on the inject path means a hand-edited bad line can't crash a lap.
- The readiness gate sits in `tickBody`, `tickRepo` and `runChain`, so no claim or attempt is spent on a product that can't boot.
- The slug path is validated by `SAFE_SLUG` before reaching the new routes.
- Value-leak fence tests (`not.toContain(value)`) on the HTTP surface, and the in-box scenario env channel closes a real gap.
- Docs and skill references are updated across the board.

## Recommendation

Fix High 1 (one-word change plus a test) and the quote round-trip (Medium 1) before merge. Medium 2 and 3 can follow as an issue if the author prefers.

## Audit Trail

| Artifact | Path |
|----------|------|
| Plan | not found |
| Implementation Report | not found |
| This Review | `.agents/reviews/pr-29-review.md` |
