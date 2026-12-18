# Code Review: PR #34 feat(engine): model admin, secret hardening and spend ceilings

## Metadata

| Field | Value |
|-------|-------|
| **Scope** | PR #34 (head 564336f) |
| **PR Number** | 34 |
| **Branch** | feat/engine-model-secrets-cost |
| **Base** | main |
| **Author** | techafreshh |
| **Date** | 2026-12-09 |
| **Gate** | high |
| **Recommendation** | NEEDS WORK |

## Summary

The PR adds model-roster administration, config-driven and stage-scoped secret injection, a secret-leak gate and daily cost ceilings. The secrets and cost parts follow existing patterns and are well tested. The new scoped `DASHBOARD_API_KEY` and the provider-edit path do not deliver the isolation they claim: each lets the holder reach credentials or code execution on the host.

## Issues Found

### Critical
None

### High Priority

1. **The scoped dashboard key can still rewrite repo config and scenarios, which is host code execution.**
   `src/factoryd.ts:127-137` allows `POST /repos/:slug/config` and `PUT /repos/:slug/scenario` for the dashboard key. The comment at `src/factoryd.ts:118-123` says the key "cannot ... rewrite a repo config". `opsSetConfig` accepts `pi`, `env`, `trusted_authors`, `secrets` and `secrets_stages` (`CONFIG_PATCH_ALLOW`, `src/ops.ts`). A holder can therefore:
   - set `pi.binary` to an arbitrary command, which host-mode repos spawn on the VPS;
   - set `env.pass_env: ["FACTORY_API_KEY", ...]` so factory keys reach agent stages;
   - add themselves to `trusted_authors`, so their issue text becomes agent prompts that run with product secrets;
   - write a scenario whose start command runs on the host.
   Any of these upgrades the scoped key to the fleet-control key. The new `POST /repos/:slug/models` route exists precisely so the scoped key does not need the full config write, so the full-config route should come out of the allowlist.
   **Fix:** drop the `POST .../config` and `PUT .../scenario` entries from `dashboardRoute`. If the dashboard must edit `limits` or `secrets_stages`, add narrow routes with their own field allowlists, like `/models`. Add a test that the scoped key gets 403 on both routes.

2. **Editing a provider can send its stored API key, or any daemon environment variable, to an arbitrary host.**
   - `src/models-admin.ts:333` keeps `existing.apiKey` when the patch omits it, but `baseUrl` (line 316) may be changed to any https URL. The smoke call (`:399`) then sends the real key to that host. Response redaction does not matter, because the key leaves in the outbound request.
   - `apiKeyEnv` (`:334`) accepts any env-var name that matches `SECRET_NAME_RE`. Setting `$FACTORY_API_KEY`, `$GH_TOKEN` or `$DASHBOARD_API_KEY` on a provider whose `baseUrl` points at an attacker makes pi send that variable as the bearer token. The smoke child gets the full `process.env` (`:399`).
   - Together these defeat the stated goal that keys never leave the VPS, for anyone holding the scoped key.
   **Fix:**
   - Require `apiKey`/`apiKeyEnv` to be supplied again whenever `baseUrl` changes, and drop the preserved key otherwise.
   - Refuse `apiKeyEnv` names that `reservedSecretReason()` flags, or restrict them to an allowlist of provider-key names.
   - Run the smoke child with a minimal environment: `HOME`, `PATH`, and the one variable named by the candidate's `apiKeyEnv`.
   - Add tests for both paths.

### Medium Priority

3. **Smoke requests will be cut at 10 seconds.** `Bun.serve` in `src/factoryd.ts:66` sets no `idleTimeout`, and the default is 10s. `POST /models/smoke` and `POST /models/providers` (one `pi` call per model, 120s timeout each) send no bytes until finished. I confirmed with Bun 1.3.14 that a 13s handler gets "socket connection was closed unexpectedly" at about 12s. The upsert keeps running and still writes the file, so the client sees a failure for a change that was applied. The tests call the functions directly with a fake runner and never cross this boundary.
   **Fix:** set `idleTimeout` (max 255s) on the server, or run smokes as a job the client polls, as `bakejobs` does. Smoking models in parallel would also shorten the wait.

4. **The leak gate also matches removed lines.** `src/stages/verify.ts:171` scans the whole `--unified=0` patch, including `-` lines. A PR that deletes a previously committed secret from a file fails verify with "the committed change contains X". Scan only added lines (those starting with `+`, excluding `+++`).

### Suggestions

- `src/secrets.ts:236-247`: `scanSessionDirForSecrets` reads only the first 20 MB of an oversized session, so a late leak in a long implement session is missed. Read the tail too, or stream in chunks.
- The session scan matches raw values in JSONL. A value containing `"`, `\` or non-ASCII is stored escaped and never matches. Also match `JSON.stringify(value).slice(1, -1)`.
- `src/models-admin.ts` `isPrivateHost` allows plain http to any `10.x`/`172.16-31.x`/`192.168.x` host, so a key can cross a LAN in cleartext. Acceptable for the key router, but worth a line in the docs.
- Bootstrap scripts (`buildMachineEnvFile` without `stageName`) still receive all declared secrets before the plan stage. That matches the documented design, but `secrets_stages` reads as if plan never sees them, so state it in `docs/design-decisions.md`.

## Issue Count

| Severity | Count | Blocks Merge? |
|----------|-------|---------------|
| Critical | 0 | No |
| High | 2 | Yes |
| Medium | 2 | No (at gate=high) |
| Suggestions | 4 | No |

## Validation Results

| Check | Status |
|-------|--------|
| Type Check (`tsc --noEmit`, via `bun run check`) | PASS |
| Lint | N/A (repo has none) |
| Tests (`bun test`) | PASS: 795 pass, 0 fail, 51 files |

Run from a worktree at `/tmp/pi-dark-factory-pr-34` (the checkout path must contain `pi-dark-factory`).

## What's Good

- The secrets contract is clear: config declares the names, `secrets_stages` scopes the agent stages, and `readDeclaredRepoSecrets` is applied at every injection site (host, compose, machine, scenarios, acceptance, `ops`).
- `patchRepoSecrets` is strict, atomic, order- and comment-preserving, and echoes only names.
- Cost ceilings reuse the existing daily-attempt pattern, run after the config reload, and cover both the serial chain and the parallel dispatcher.
- Model writes use a candidate roster, smoke before swap, 600-mode atomic replace, pruned backups, and refuse to remove models or providers that repos still route to.
- `GET /config` redacts `origin_url` for the scoped key.

## Recommendation

Fix the two High findings before merge. Both are about the scoped key, which is the PR's main safety claim, and each needs a small route or validation change plus tests. Medium 3 is cheap to fix in the same pass. The stacked dashboard PR should not merge until the scoped-key behavior is settled.

## Audit Trail

| Artifact | Path |
|----------|------|
| Plan | not found |
| Implementation Report | not found |
| This Review | `.agents/reviews/pr-34-review.md` |
