# PRD-delivery acceptance — the verify-stage e2e gate, the drain-time walk, and the security audit

Status: implemented 2026-11-13; PR screenshot evidence added 2026-12-11; the e2e gate is ON by default (prd_check and security remain opt-in). The per-issue contract (the
scenario gates) already proves each lap did its own job; this layer proves the
**product as a whole delivered the PRD**, and that the code does not carry
known security problems. Every finding loops back through the normal lap
machinery — the factory files the issue, a lap builds the fix, the gates re-run.

Three capabilities, one config block (`docs/acceptance.md` config keys live in
the repo config's `acceptance` block; e2e defaults ON and skips safely until a
suite exists, while prd_check/security default OFF because they spend tokens
or file issues; the `security_public` sub-flag defaults ON):

```jsonc
"acceptance": {
  "e2e": true,              // verify gate: run the authored browser suite on every lap (on by default)
  "prd_check": false,       // drain-time: walk the whole PRD against the live product
  "security": false,        // per-merge: penthera scan of merged main
  "security_public": true,  // file/show findings on PUBLIC repos; false = sensitive tracker
  "severity_floor": "medium",
  "e2e_minutes": 10,
  "prd_minutes": 25
}
```

## The tools and the split

| tool | role |
|---|---|
| [e2e](https://e2e.com) (Apache-2.0, `e2e` on npm) | the authored test suite: Playwright-style deterministic assertions + `agent.act` natural-language steps (recorded to a replay cache, so per-merge runs mostly replay without model calls) |
| [agent-browser](https://agent-browser.dev) (Chrome/CDP CLI) | the drain-time PRD walk: the acceptance agent drives the live app like a user |
| [penthera](https://penthera.org) (MIT, `npx penthera`) | the static security scan: secrets, risky routes, dependency behaviour, AI-setup rules — offline, no product code executes |

## Where things live (acceptance is outside the repo, always)

- `state/repos/<slug>/prd.md` — the delivery contract. Written by `backlog`
  slicing (the slice bumps the **acceptance generation**; a new backlog is a
  new contract, so a stale PASS never outlives its generation). Replaceable
  without re-slicing via `POST /repos/<slug>/prd` (`dark-factory prd`). The
  repo's committed `DESIGN.md` (drafted at onboarding with `design`) is the
  visual companion the PRD walk reads alongside the PRD.
- `state/repos/<slug>/e2e/` — the authored suite (`e2e.config.ts` +
  `*.e2e.ts`). Authored by the acceptance agent during the first walk; runs
  are deterministic afterwards. `e2e.config.ts` must default-export its config
  with `satisfies E2EConfig` — `defineConfig` was removed in e2e 0.5, and
  importing it makes config load fail (`CONFIG_LOAD_FAILED`), the run write no
  report, and the gate skip as infra. A walk-authored suite is checked with
  `e2e list` before it is installed; a config that fails to load is refused
  and the previous suite stays in place. The implementing agent can never tune
  against this gate — same rule as `runtime.json`/`holdout.json`.
- `state/repos/<slug>/acceptance.json` — the verdicts: `{gen, last
  (PRD walk), last_security (penthera), runs (daily counters)}`.
- `state/repos/<slug>/screens.json` — the success tour's curated routes
  (`[{name, path, wait_for?, full_page?}]` or `{setup?, routes}`; `setup` is a
  shell snippet run in the tour's agent-browser session before screenshots,
  with `$BASE_URL`/`$PORT` and the repo's declared product secrets
  (`secrets.env`, not `pass_env`) in the environment — sign in there to capture
  protected screens); the acceptance agent may author it during a walk.
- `state/repos/<slug>/evidence/<run>/` — the visual evidence of one suite run:
  `report.json`, `manifest.json`, `artifacts/**` (runner screenshots) and
  `tour/**` (success-tour captures). Disposable, pruned by count and age.

## 1. The verify gate carries the e2e suite

The authored browser suite is a **verify-stage gate**, not a post-merge
hook: `runVerify` (src/stages/verify.ts) runs it in the same product-up
window the scenario probes use — host/compose host-side, machine modes on
the lap's OWN box (no machine boot per merge; the merge queue's re-verify
after a rebase re-runs it in the still-alive lap box, which is exactly the
"branch content = what main is about to become" moment). A failing suite
is a **gate failure** like a failed probe: it blocks the merge and routes
into the repair loop with the failing tests as findings — the agent fixes
it before anything lands, and nothing files issues at merge time.
Fail-fast: a product that failed its probes skips the browser. The gate
skips while no suite exists (the drain-time walk authors one) or the flag
is off; `acceptance.e2e_minutes` caps a run. The runner exports `CI=1`,
which gives failed tests one automatic retry — a flaky test gets a second
chance before it blocks a merge, but the contract is still deterministic
suites: the prd-acceptance skill's authoring rules say so, and a suite that
needs retries to stay green is a bug in the suite. Machine repos on the shared
dev base already have the browser (`foreman base bake`); a per-repo golden
snapshot needs a re-`bake` with the flag on (the bake smoke fails loudly when
a platform cannot carry one).

**The PR sees the evidence.** After every verify, the factory posts one
report-only comment on the PR: the e2e verdict (✅/❌ with the failing
tests, ⏭️ infra-skip with its reason), the screenshots (§4), and — when
`acceptance.security` is on — a **branch penthera scan** (static, host-side,
token-free, `ref` = the lap branch). The branch scan never gates and never files: inherited
findings are the post-merge scan on merged main's job, and the comment
follows the same disclosure rule as issue filing — on a public repo it
carries counts, never file/line/sink. A comment failure is a receipt;
it never touches the lap.

## 2. The post-merge audit

After every squash-merge (serial post-merge block and the parallel merge
queue's landing alike), `runPostMergeExtras` (src/postmerge.ts) runs, each
step individually caught — a hook failure is a receipt, never a lap error:

1. **penthera** (`acceptance.security`) — a detached worktree of merged main,
   scanned host-side for EVERY execution mode (it is static: no product code
   runs on the VPS). The JSON report (`-o`) is parsed against the captured
   fixture shape; unparsable output files NOTHING (fail closed). Findings at
   or above `severity_floor` become deduped `[security]` issues (fid-stable
   titles; ≤10 per scan, overflow summarized in the last issue's body).
   Penthera's own fix diffs are deliberately NOT applied — a fix goes through
   plan/implement/verify/review like every other change.

   **Visibility (operator call, 2026-11-16): findings are public by
   default.** `acceptance.security_public` defaults to true — findings file
   and show in the PR evidence comment on public repos exactly as they do on
   private ones. A repo that treats its tracker as sensitive opts OUT with
   an explicit `security_public: false`: the scan still runs and receipts
   there, it just does not publish, and an unreadable visibility (gh failed)
   fails closed for that repo — the opt-out's whole point is preventing a
   one-way disclosure, so its failure mode must not publish.

   **Sticky closes need the `wontfix` label.** The factory closes an issue
   itself when it merges the fix, so a bare close suppresses nothing: a
   finding that survives its own fix (or a regression) re-files on the next
   scan, exactly as it should. A human who decides NOT to fix a finding
   adds the `wontfix` label and closes it — the scan then never re-files
   that finding (gh 2.45 cannot read a close's `stateReason`, so the label
   is the signal). GitHub's default label set includes `wontfix`; if a repo
   removed it, create it again (`gh label create wontfix --repo R --color
   F9D0C4`) or the suppression signal has nowhere to live.
2. The pre-existing scenario regression (`runPostMergeRegression`) is
   unchanged and runs alongside. The browser e2e suite is NOT here — it is a
   verify-stage gate (§1): its failures block the merge through the repair
   loop instead of filing issues after the fact.

`status` shows the security verdict per repo (`dark-factory acceptance SLUG
--status`); the e2e gate's outcome lives in the verify evidence sidecar and
the review prompt.

## 3. The drain-time PRD acceptance walk

When a tick finds nothing claimable and every open issue is a deferred
factory class (discovery/security/minor — `openIssuesAllDeferred`), the
repo's backlog is **drained** and `maybeDrainAcceptance` runs the walk
(src/stages/acceptance.ts `runPrdAcceptance`):

1. Serve the product the deterministic way (the runtime scenario's
   setup → start → readiness via the scenario runners' `onReady` seam — the
   acceptance never trusts an agent to start what it judges). Machine modes
   use the `pdf-<slug>-i0` machine; the janitor spares it while the walk's
   marker (`acceptance.running`, live pid) says otherwise.
2. Run the authored suite (results feed the agent's judgment).
3. Run the **acceptance agent stage** (recorded in `stage_runs` as
   `stage="acceptance"` with the lap_id-0 sentinel; it burns no implement
   attempt from the daily ceiling): the PRD text + suite results + the live
   URL; the agent walks every deliverable with agent-browser and ends with
   the parseable contract:
   ```
   GAPS:
   - <requirement> :: <what is missing/wrong> :: major|minor :: <repro>
   VERDICT: DELIVERED
   ```
   Lenient parse, fail closed: no VERDICT/GAPS structure → the walk records
   FAIL and files nothing.
4. Each gap → a deduped `[prd-gap]` issue (major = a PRD deliverable the
   build lacks; minor = polish, labeled `minor` and deferred by intake until
   the roadmap drains). A walk with no gaps records
   `last = {status: "pass", main_head, gen}`.

**The loop:** gaps filed → laps build them → merges re-run the scenario
regression (`runPostMergeRegression`) → drain again → the walk re-runs (a
PASS is only skipped while main is exactly the sha it was recorded on and
the generation is unchanged). A walk that
fails WITHOUT filing anything (unparsable verdict, broken product) is capped
at 2 automatic runs per UTC day so the loop cannot burn tokens forever;
manual runs (`dark-factory acceptance SLUG`, `POST /repos/<slug>/acceptance/run`)
bypass the cap.

## 4. Visual evidence — screenshots in the PR

The `e2e` runner already captures screenshots on failed attempts (its report
lists `artifacts` with kind `screenshot` and a path under `.e2e/`). Verify
now collects them, adds a success tour, stores the run outside the repo, and
renders the images in the same PR evidence comment:

- **Failure artifacts** — `runSuiteInLane` copies the reported screenshots
  out of the host's `.e2e/` (or out of the box's framed artifact tar), capped
  at 20 MB, screenshots only. A missing/oversized artifact is a receipt, never
  a gate failure.
- **Success tour** (`acceptance.screens`, default true) — after a GREEN
  suite, agent-browser screenshots the product's key routes: the runtime
  scenario's `127.0.0.1:$PORT/<path>` commands (best effort — probes are shell
  commands), `readiness_path`, `/`, and any curated `screens.json` routes.
  Knobs: `screens_max` (default 8), `screens_mobile` (390×844 second shot),
  `screens_full_page` (default true). No agent-browser → skip with a receipt;
  a route that fails to load skips one shot. **Authenticated screens:**
  `screens.json` may be an object `{ "setup": "<shell commands>", "routes":
  [...] }`; `setup` runs in the same agent-browser session before the
  screenshots with `$BASE_URL`/`$PORT` and the repo's declared product secrets
  exported on both host and machine lanes (put credentials in `secrets.env`,
  not `pass_env`; `$BASE_URL`/`$PORT` always win over same-named secrets). Sign
  in via a dev-login route or seeded login form; never hardcode credentials. A
  failing setup fails the tour with a clear note carrying the exit code and
  redacted output tail. A walk-authored `screens.json` is validated against the
  live product during collection; if its setup fails it is rejected, the
  previous factory-state file is kept, and a receipt records the redacted
  failure.
  Without `setup` the tour browses anonymously — a route behind a login
  captures the login page, so author `setup` + protected routes when the
  product has login-gated key screens.
- **Storage and publishing** — each run lands in
  `state/repos/<slug>/evidence/<run>/` and is pruned to the newest
  `PDF_EVIDENCE_KEEP` runs (10) and `PDF_EVIDENCE_DAYS` (30). With an
  S3-compatible bucket (`EVIDENCE_S3_ENDPOINT`, `EVIDENCE_S3_BUCKET`,
  `EVIDENCE_S3_ACCESS_KEY_ID`, `EVIDENCE_S3_SECRET_ACCESS_KEY`,
  `EVIDENCE_S3_REGION=auto`), each PNG is uploaded under
  `evidence/<slug>/<run>/` and presigned for `EVIDENCE_URL_TTL_SECONDS`
  (default 604800 = R2's 7-day maximum). Cloudflare R2 is the recommended
  host (10 GB free, zero egress); MinIO and Backblaze B2 use the same API.
  `PDF_EVIDENCE_USE_S3_FALLBACK=1` reuses the backup bucket. With no bucket
  the comment names the on-host directory instead of pretending the images
  are available. Local runs prune automatically; add a bucket lifecycle rule
  expiring the `evidence/` prefix (30–60 days) so uploaded objects do not
  accumulate forever.
- **The comment** — the existing `## Acceptance evidence` comment gains a
  `### Visual evidence` section: per-test table (failures first, with
  durations and a flaky callout), the failing test's screenshot inline, and
  the tour in a collapsible grid. It is still report-only and upserted, never
  a gate.

GitHub's API cannot attach image files to a comment (the body is markdown
only); the images render inline because the comment embeds a URL — the
presigned bucket URL is the supported path. Signed URLs are bearer tokens
with a short expiry: screenshots are treated as non-secret product UI. They
are captured exactly as the product renders them, so a build whose UI shows
real credentials or customer data will publish that content — use synthetic
test data for the suite and tour, and shorten `EVIDENCE_URL_TTL_SECONDS` if
the product's UI is sensitive.

The e2e gate is on by default since 2026-12-11. A repo onboarded earlier
whose stored config has no explicit `acceptance.e2e` key starts enforcing its
suite on the next tick; set `{"acceptance":{"e2e":false}}` to opt out.

## 5. Provisioning the toolchain

Browser e2e needs Chromium + node 22+ + the `e2e` package + agent-browser.
One canonical script per lane (src/browserbake.ts) so every lane installs the
same thing:

- **host/compose repos** — `foreman host-tools` (or `POST /host-tools`)
  installs under `~/.pdf/e2e-toolchain` (+ browsers beside it) and ends with
  a headless Chromium launch smoke. Once per VPS.
- **machine repos** — a shared dev base from `foreman base bake` always
  carries the toolchain (`/opt/pdf-e2e` + Chromium + agent-browser +
  penthera), so every repo on `"snapshot": "shared-base"` has it without a
  per-repo bake. A per-repo `foreman bake <slug>` appends the toolchain only
  when `e2e` or `prd_check` is on, then smokes an in-box browser launch
  before snapshotting. **A bake whose browser cannot launch fails loudly
  (exit 31)** — the egress caveat: instabox/boxd are unrestricted, but
  Daytona Tier 1/2 and InstaVM Free run allowlists that may block
  apt/browser CDNs. Run the bake per platform and trust the smoke.

The agents get the `prd-acceptance` skill (pi-skills/) with the walk method
and the output contract; agent-browser's own skill ships alongside.

## Priority and labels

`prioritizeDiscoveries` (src/stages/intake.ts) orders the factory classes:

- `[security]` findings join discovery majors at the FRONT (a vulnerable main
  must not accumulate merges);
- `[prd-gap]` majors are product work — they ARE the roadmap;
- every minor-labeled factory issue defers behind the roadmap, exactly like
  minor discoveries.

All three classes file through `fileFactoryIssues` (src/fileissues.ts) —
title-deduped against open issues, labels created on demand, one failed
create never loses the batch.

## Deliberate trade-offs (review 2026-11-14)

- **Acceptance machines are not counted in the fleet slot pools** — the same
  standing rule as bake and `scen-test` machines (docs/parallel-mode.md,
  "Not in scope"). Only the drain walk boots one (the e2e gate rides the
  lap's own box), so the over-subscription risk is one acceptance machine
  per draining repo; the platform's own cap-reject and the 10-minute
  slot-queue deadline stay as the fallback. On a fleet at the edge of its
  caps, keep one pool slot of headroom.
- **The e2e gate adds `e2e_minutes` to every lap's verify** (plus the
  merge queue's re-verify after a rebase — the same box, no extra boot).
  The post-merge extras still add a scan (≤10 min) inside the chain budget;
  in parallel mode a landing lane holds the merge queue through its
  penthera scan. Every step is individually try/caught, so the chain never
  enters the error path. If the lap latency bites, the knobs are
  `acceptance.e2e_minutes`, `PDF_SECURITY_SCAN_MINUTES`, or turning off
  `acceptance.e2e` per repo (the drain walk still runs the suite at the
  end — you lose only the per-merge attribution).

## Cost model

- The per-merge penthera scan is token-free (static tool).
- The success tour and artifact collection are local browser/file work — no
  model tokens. Uploads are a few hundred KB per run, pruned by count and age;
  a private R2/B2 free tier holds months of laps.
- Per-merge e2e runs mostly replay cached `agent.act` steps; the suite's
  model calls ride the repo's `pass_env` provider keys (OpenRouter etc.).
- The drain walk is one agent stage per run (`acceptance.prd_minutes`, 25
  default) + the suite. Acceptance stage rows do NOT count toward
  `limits.daily_attempts` (that ceiling counts implement stages only) — the
  walk's bound is its timeout, the daily cap, and the due-ness rules.

## Rollout checklist (per repo)

1. The e2e gate is already on by default (it skips until a suite exists).
   Turn on the opt-in loops: `dark-factory config SLUG --json '{"acceptance":{"prd_check":true,"security":true}}'`
2. Provision: `dark-factory host-tools` (host/compose), or use the shared dev
   base / re-`bake` a per-repo snapshot (machine repos — the verify gate's
   in-box suite and the walk's machine both need the browser in the base).
3. Optional but recommended — inline PR screenshots: set
   `EVIDENCE_S3_ENDPOINT/BUCKET/ACCESS_KEY_ID/SECRET_ACCESS_KEY` in
   `factoryd.env` (R2 recommended; no public bucket needed). Without it the
   evidence comment names the on-host directory. Tune
   `EVIDENCE_URL_TTL_SECONDS`, `PDF_EVIDENCE_KEEP`, `PDF_EVIDENCE_DAYS`.
4. Store/refresh the contract: slicing a backlog does it; otherwise
   `dark-factory prd SLUG --prd-file PRD.md`.
5. Walk once by hand: `dark-factory acceptance SLUG` — expect either a PASS
   or the first `[prd-gap]` issues. The walk also authors the suite and
   `screens.json` (the success-tour routes). Both manual verbs take the repo
   lock for the whole run (the walk can hold it for `prd_minutes` plus machine
   boot), so ticks for that repo answer "a tick is live" until it finishes —
   run them when the repo is idle.
6. Watch `laps.log` for the per-merge `post-merge extras:` receipts and for
   `evidence note:` / `evidence publish:` lines from the visual pipeline.
