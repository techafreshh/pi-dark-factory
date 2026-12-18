# Code Review: PR #39 feat(dashboard): model detection and modal provider form

## Metadata

| Field | Value |
|-------|-------|
| **Scope** | PR #39 |
| **PR Number** | 39 |
| **Branch** | feat/dashboard-model-detection |
| **Base** | main |
| **Author** | techafreshh |
| **Date** | 2026-12-11 |
| **Gate** | high |
| **Recommendation** | NEEDS WORK |

## Summary

The PR adds `POST /models/detect` (roster, then the provider's `/models`, then models.dev, then `pi --list-models`), a reusable modal, and a rewritten Models form with a per-level thinking editor. The credential handling is careful: a stored key goes only to the stored base URL, typed `$`/`!` references are refused, probes use `redirect: "manual"`, and `PDF_MODEL_HOSTS` applies to scoped keys. One High issue blocks the merge. The slug is passed to `pi --list-models` as an argv element and is not checked for a leading `-`, so a scoped dashboard key can inject pi flags.

## Issues Found

### Critical
None

### High Priority

**H1. Argument injection into `pi --list-models <slug>` (`src/models-admin.ts:1462`, validation at `:1480`)**
`opsModelDetect` only rejects whitespace and length over 200. A slug such as `--version` or `--extension=<path>` reaches `sh([pi, "--list-models", slug])` as a flag. I confirmed that pi parses it as a flag: `pi --list-models --version` prints `0.80.2`. pi has `--extension, -e <path>`, which loads and runs code. The step also runs only when nothing earlier matched, which a junk slug guarantees. The route is open to the scoped dashboard key, and `factoryd.ts:151-155` states that scoped keys must not reach host code execution (`pi.binary`, `pass_env`, start commands). Whether this can be exploited depends on whether a loadable path is reachable. The slug still crosses a trust boundary into a privileged subprocess with the daemon's environment, and the PR doesn't guard it.
Fix:
- Reject slugs that start with `-` in `opsModelDetect` with a 422, next to the whitespace check.
- Also restrict the slug to a conservative charset, for example `/^[A-Za-z0-9][A-Za-z0-9._:\/@+-]*$/`.
- Add a test that `--version` and `-e=x` return 422 and never invoke `piListModels`.

### Medium Priority

**M1. A bad base URL aborts the whole detection (`src/models-admin.ts:1551`)**
`validateBaseUrl` throws a `ModelAdminError(422)` inside the probe branch. If the form holds a typed key and a half-typed or `http://public-host` base URL, the user gets a hard error. The roster and models.dev results, which don't need the URL, are lost. Catch the error and push a note such as `provider probe skipped: <message>`, then continue to the catalog.

**M2. The "never follow redirects with a credential" claim has no test (`:1382`, `:1388`)**
The PR lists this as a safety property. There is no test that a 3xx answer produces the "not followed" note, and none that a second fetch is never made. Add one with a `fetchImpl` that returns `302` with a `Location` header.

**M3. A roster entry that says `reasoning:false` can still receive a catalog level map (`applyCatalogModel`, `:1230-1245`)**
`thinkingLevelMap ??= map` runs regardless of `reasoning`, so a roster row with `reasoning: false` returns `reasoning: false` plus a populated map. In the UI, `hasThinking` makes the save write the map while `reasoning` is omitted. Skip the catalog map when `result.reasoning === false`, or let the map set `reasoning = true`.

### Suggestions

- `src/models-admin.ts:1098,1532`: `operator` defaults to unrestricted when omitted. A future caller that forgets the option gets the privileged path. Prefer `operator: boolean` as required, or default to the restricted path.
- `:1532-1552`: with `PDF_MODEL_HOSTS` unset, a scoped key plus a typed literal key can make the daemon GET `<anything>/models`. That includes http to loopback and LAN hosts. The notes (`answered HTTP n`, `fetch failed (ECONNREFUSED)`) act as a blind port-scan oracle. This matches the existing create and smoke behavior and the accepted risk in `docs/design-decisions.md`. The detector is cheaper to abuse because it writes nothing. Consider returning a generic note for scoped callers.
- `:1299-1330`: concurrent cold requests each download the roughly 7 MB catalog, and the size cap is checked after `res.text()` has read the whole body. Cache the in-flight promise. A streaming size check would be stronger.
- `:1166`: `catalogCost` copies every numeric key from models.dev (for example audio or reasoning prices). Whitelist `input`, `output`, `cacheRead` and `cacheWrite`, the keys `validateModel` checks.
- `:1530`: `sameHostAsExisting` compares the full base URL, not the host. Rename it to `sameBaseAsExisting`.
- `dashboard-ui/src/pages/models.tsx` `toggleThinking`: turning a level off and on again replaces a custom mapping (for example `high: "xhigh"`) with the level's own name. This contradicts the "custom map round-trips verbatim" claim after a manual toggle. Keep the previous value in the row, or document it.

## Issue Count

| Severity | Count | Blocks Merge? |
|----------|-------|---------------|
| Critical | 0 | No |
| High | 1 | Yes |
| Medium | 3 | No (gate=high) |
| Suggestions | 6 | No |

## Validation Results

| Check | Status |
|-------|--------|
| Type Check | PASS (`tsc --noEmit` for the root and for `dashboard-ui`) |
| Lint | N/A (the repo has no lint script) |
| Tests | PASS (`bun run check`: 838 pass, 0 fail) |

I did not rebuild `dashboard-ui/dist` to check that it matches the source.

## What's Good

- The credential rules are enforced in code and tested: stored keys only at the same base URL, env references refused, a redirect-less probe, and `PDF_MODEL_HOSTS` for scoped keys.
- The source precedence is explicit and tested. The `none` to `off` mapping and the exact effort-level map are covered.
- The negative cache and the catalog URL override keep the tests offline.
- The modal is accessible, with focus trap, Escape, scroll lock and reduced-motion support.
- A stale detection answer can't overwrite a row that was edited after the request (`row.id.trim() !== slug`).
- The docs were updated with the route.

## Recommendation

Fix H1 and add its test before merging. M1 to M3 are worth fixing in the same pass, because each is a few lines.

## Audit Trail

| Artifact | Path |
|----------|------|
| Plan | none found |
| Implementation Report | none found |
| This Review | `.agents/reviews/pr-39-review.md` |
