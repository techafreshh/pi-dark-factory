# Code Review: PR #29 (round 3, independent pass)

## Metadata

| Field | Value |
|-------|-------|
| **Scope** | PR #29, `feat(secrets): per-repo product secrets injected into laps` |
| **PR Number** | 29 |
| **Branch** | feature/per-repo-secrets |
| **Base** | main |
| **Author** | techafreshh |
| **Head reviewed** | 3047bfc |
| **Date** | 2026-12-06 |
| **Gate** | high |
| **Recommendation** | APPROVE |

## Summary

This pass re-read the full source diff (52 files, +1234/-47) without relying on the earlier rounds, and traced every call site that spawns a stage, runs a scenario, or builds a machine env file. All injection channels are wired, values do not leave through any read path, and the head is unchanged since round 2. I found no Critical, High or Medium issues. Four optional suggestions remain, two of them carried over from round 2.

## What I traced

| Question | Result |
|----------|--------|
| Does every call that runs product code receive the secrets? | Yes. `callPi` (via `makeCallStage`), `runScenario` (verify x3, ops x2, acceptance), `runScenarioInMachine` (verify, ops, acceptance), `buildStageCmd` compose flags, and `buildMachineEnvFile` in all six machine drivers pass them. |
| Is any call site left without them on purpose? | `tick.ts:882` and `tick.ts:1126` build the env file for reset-to-base and rebase scripts. Both are git-only, so omitting `stateDir` is correct. Bakes and `security.ts` are excluded by design. |
| Can a value leave through a read path? | No. `opsSecretsGet`, `opsSecretsSet`, `opsStatus`, the receipt line, the dashboard and the CLI output carry names and counts only. `readJson` swallows a malformed body instead of echoing it. |
| Is the file protected at rest? | Written to a tmp file with mode 600, `chmod`ed (umask-safe), then renamed. `state/` is git-ignored. `bin/backup.ts` `REPO_FILES` is an explicit allowlist that does not include `secrets.env`. |
| Can the slug escape the state directory? | No. `factoryd` applies `SAFE_SLUG` before routing, and the ops functions require an existing `config.json`. |
| Can a hand-edited file inject a reserved name? | No. `readRepoSecrets` goes through `parseLine`, which rejects reserved names, and `agentEnv` re-applies `DENY`. |
| Shell safety of exports | Names pass `SECRET_NAME_RE`, and values pass through `escapeSh`. Values are single-line because the parser splits on `\r?\n`. |

## Issues Found

### Critical
None

### High Priority
None

### Medium Priority
None

### Suggestions

1. **`src/scenario.ts:458` exports empty values.** `renderSecretExports` emits every entry from `readRepoSecrets`, so an undeclared `K=""` is exported as `K=''` in the box. `buildMachineEnvFile` (`machine.ts`), the compose flags (`env.ts`) and `agentEnv` all skip empty values. Filter on `v !== ""` in `renderSecretExports`, or at the call site, to match them.
2. **`src/secrets.ts:64` `GIT_` and `LD_` prefixes are broad** (carried over from round 2). A name like `GIT_LFS_TOKEN` is refused with "delivered by the factory itself", which is wrong for those names. A separate message for the plumbing prefixes would be clearer.
3. **`bin/dashboard.ts:101-120` keeps its own copy of the line parser** (carried over from round 2). It matches today. Exporting `readRepoSecrets` or `secretsStatus` from `src/secrets.ts` would stop it drifting.
4. **The reserved list covers the shell hijack class but not interpreter ones.** `NODE_PATH`, `PYTHONPATH`, `PYTHONSTARTUP`, `RUBYOPT` and `PERL5OPT` are not blocked, though `NODE_OPTIONS` is. The author is the operator, so this is a typo guard and not a security boundary. Either add them or word the comment above `RESERVED_SECRET_NAMES` so it does not imply full coverage.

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
| Type Check (`bun run typecheck`) | PASS (0 errors) |
| Lint | N/A (no linter configured) |
| Tests (`bun test`) | PASS (746 pass / 0 fail, 48 files) |

## What's Good

- Reusing the existing channels (`agentEnv` overlay, `buildMachineEnvFile`, bare `-e KEY`) keeps one place per channel where injection happens.
- The file is the source of truth for values, and the host environment can neither supply nor override them.
- The in-box scenario prefix closes a real gap: machine scenarios previously had no env channel.
- The readiness gate sits in the serial tick, the chain loop and the fleet tick, so a deleted secret stops a chain before the next claim.
- `opsStatus` keeps the secrets view when the GitHub probe fails.
- Tests include the value-leak fence (`not.toContain(value)`) and the quote round-trip.
- The documented limitation (agent stages can echo secrets into session logs) is stated plainly in `docs/operations.md`.

## Recommendation

Ready to merge. The four suggestions are optional follow-ups.

## Audit Trail

| Artifact | Path |
|----------|------|
| Earlier rounds | `.agents/reviews/pr-29-review.md`, `.agents/reviews/pr-29-review-round2.md` |
| This Review | `.agents/reviews/pr-29-review-round3.md` |
