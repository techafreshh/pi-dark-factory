# Code Review: PR #40 — screenshot evidence in PRs and e2e on by default

## Metadata

| Field | Value |
|-------|-------|
| **Scope** | PR #40 |
| **PR Number** | 40 |
| **Branch** | feat/e2e-evidence |
| **Base** | main |
| **Author** | techafreshh |
| **Date** | 2026-12-11 |
| **Gate** | high |
| **Recommendation** | NEEDS WORK |

## Summary

The PR parses per-test e2e results and runner screenshots, adds a success tour (agent-browser), stores each run under `state/repos/<slug>/evidence/`, publishes PNGs to an S3-compatible bucket and embeds presigned URLs in the verify evidence comment. It also flips `acceptance.e2e` to default on. The design is sound (best-effort, never a gate, evidence outside the repo) and `bun run check` is green (tsc clean, 874 pass / 0 fail). Two defects block at the default gate: the evidence pipeline follows symlinks and publishes whatever they point at, and the box lane ships image tars through a stdout channel capped at 4 MB, so the default tour fails on realistic pages.

## Issues Found

### Critical
None

### High Priority

**H1. Symlinked artifacts are copied and published (host file exfiltration to a bearer URL).**
`src/evidence.ts` `collectArtifacts` (≈L139-165), `extractTarBytes` (≈L168-180), `publishEvidence` (≈L245-265); `src/stages/acceptance.ts` `captureTour` box branch.

`safeRelPath` only checks the path lexically. `collectArtifacts` then uses `statSync` + `copyFileSync`, both of which follow symlinks, and trusts the report's own `kind: "screenshot"`. The report is produced by an agent-authored suite, and in the host lane `.e2e/` is written by code the agent controls. Reproduced:

```
ln -s /tmp/poc/secret.env /tmp/poc/src/.e2e/shot.png
collectArtifacts({ sourceRoot: ".../.e2e", artifacts: [{kind:"screenshot", path:"shot.png", ...}] })
→ artifacts/001-shot.png contains "SECRET=1"
```

`publishEvidence` then uploads it as `image/png` and puts a 7-day presigned URL into the PR comment. The box tour path has the same gap: `tar czf - -C /tmp/pdf-evidence-tour .` includes symlinks, `extractTarBytes` unpacks them into the evidence dir, and `captureTour` only checks `existsSync`/`statSync` (both follow links), so a link such as `01-home.png -> <factory state path>` is "captured" and uploaded. This project's safety model is explicitly "agents run away from the factory's keys", so this needs closing even though the attacker model needs a prompt-injected agent that knows host paths.

Fix:
- Use `lstatSync` and require `isFile()` (reject symlinks and hardlink-count > 1 is optional) in `collectArtifacts`, in the `captureTour` file loop, and again in `publishEvidence` before `readFileSync`.
- Require an image extension and check magic bytes (PNG `89 50 4E 47`, JPEG `FF D8 FF`, WebP `RIFF....WEBP`) before storing/uploading; derive the content type from the sniffed bytes, not the name.
- Reject non-regular members when unpacking box tars (list with `tar -tvzf` first and refuse `l`/`h`/device entries, or extract with a filter), and in the box tour pack command use `find ... -type f \( -name '*.png' ... \)` as the artifact command already does.
- Add tests: symlink artifact → skipped with a note; symlink in the tour dir → not published; non-image bytes named `.png` → rejected.

**H2. Box-lane image transport exceeds the 4 MB stdout cap, so the default tour (and larger failure screenshots) silently fail.**
`src/stages/acceptance.ts` `e2eRunCommand` (artifact frame, 20 MiB gate) and `captureTour` box branch (`tar | base64 -w0`).

Every machine driver truncates stdout at `STDOUT_CAP = 4_000_000` (`machine.ts:56`, `machine-boxd.ts:32`, daytona/e2b/instavm/docker-cloud likewise). base64 inflates by 4/3, so about 3 MB of tar is the real ceiling, not the 20 MiB the command and `EVIDENCE_MAX_BYTES` imply. PNGs do not compress, and the defaults are `screens_max: 8` full-page shots, so a tour of rich pages can exceed that. Consequences:
- Tour: the b64 is cut mid-stream, `tar -xzf` fails ("unexpected EOF"), `extractTarBytes` throws, and `captureTour` returns `shots: []` with a "tour transport error" note. Files extracted before the cut are discarded because of the early return.
- Artifacts: the frame ends without `PDFE2EARTIFACTSEND`, so `artifactsTar` is `null` and the note says only "the box returned no artifact archive".
- The frame sits before `PDFE2ELOGBEGIN`, so a large frame also drops the log tail that `parseE2eRunOutput` relies on.

Fix: fetch images one at a time (one `machine.bash` call per file, each well under the cap, with a per-file size check) or pack in chunks; or re-encode/limit in the box (`screens_full_page` height cap, JPEG) so total stays below ~3 MB; move the artifact frame after the log frame; make the size gate in the script match the real cap. Add a test using a fake box whose stdout is truncated at the cap.

### Medium Priority

**M1. Publishing and pruning run inside the product-up window.**
`src/stages/verify.ts` (≈L227-285, inside the `afterProbes` callback). After the suite, the code runs the tour (up to 180 s + 120 s pack), then `pruneEvidence` and sequential S3 uploads (`publishEvidence`, one await per file, no timeout) while the product and the scenario window are held open. A slow or hung bucket extends the window with no bound. Collect artifacts and the tour inside the window, but call `publishEvidence` after the window closes (the comment is written later anyway), and give uploads a timeout.

**M2. Default flip needs an upgrade note in the changelog/PR for already-onboarded repos with a suite on disk.**
`src/config.ts` DEFAULTS, `src/ops.ts` `opsOnboard`. Any repo whose stored config has no `acceptance.e2e` now starts enforcing its suite as a merge gate on the next tick. The PR notes mention explicit `false`, which is right, but nothing lists which repos are affected. Consider a one-time receipt per repo on first tick that gates by default so an operator sees why a lap started blocking.

### Suggestions

- `src/notify.ts` `renderEvidence` (≈L56-70, L33): the comment prints `e.dir` and `publishNote` (host filesystem path of the VPS) into a PR comment, which is public on public repos. Print only the run id and keep the path in the receipt/ledger.
- `src/notify.ts` (≈L37): `t.error` is placed in a ``` fence; an error containing ``` closes the fence and injects markdown/HTML into the comment. Use a longer fence or strip backticks.
- `src/stages/acceptance.ts` tour script: `wait_for` from `screens.json` is passed as `agent-browser wait "$__w"`; a value starting with `-` is read as an option. Prefix with `--` or reject leading `-`.
- `e2eRunCommand`: the 20 MiB tar is dropped whole when over the limit. Even after H2, prefer dropping individual files over losing every screenshot.
- `pruneEvidence` only removes local runs. The docs already ask for a bucket lifecycle rule; consider logging a one-time receipt when a bucket is configured, since bucket growth is otherwise invisible.
- Failure screenshots of a product started with the repo's secrets are published unredacted. Worth one sentence in `docs/acceptance.md` next to the TTL warning.

## Issue Count

| Severity | Count | Blocks Merge? |
|----------|-------|---------------|
| Critical | 0 | No |
| High | 2 | Yes |
| Medium | 2 | No (gate=high) |
| Suggestions | 6 | No |

## Validation Results

| Check | Status |
|-------|--------|
| Type Check (`tsc --noEmit`, via `bun run check`) | PASS |
| Lint | N/A (no lint script in this repo) |
| Tests (`bun test`: 874 pass, 0 fail, 52 files) | PASS |

## What's Good

- Evidence is strictly best-effort: every collection/tour/publish step is wrapped so a failure becomes a receipt, never a lap failure or a gate.
- Evidence lives under factory state, not the product repo, with run-id naming, atomic manifest writes and dual-cap pruning.
- `safeRelPath` and `safeName` handle lexical traversal; shell interpolation in the tour script goes through `shQuote`.
- The `parseE2eRunOutput` change reads the report from the segment before the artifact frame, so a large tar cannot be mistaken for the report. The parser tests use the real captured fixtures, as `docs/development.md` requires.
- HTML escaping in the comment renderer, presign TTL clamped to R2's 7-day maximum, dedicated bucket by default with the backup bucket as an explicit opt-in.
- Docs, config template, setup skill and docker env example were updated together.

## Recommendation

Fix H1 and H2 (with the listed tests), then re-run `bun run check`. M1 is cheap to fix in the same pass. The rest can follow.

## Audit Trail

| Artifact | Path |
|----------|------|
| Plan | not found |
| Implementation Report | not found |
| This Review | `.agents/reviews/pr-40-review.md` |
