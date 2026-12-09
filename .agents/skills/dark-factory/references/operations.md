# Operating the factory

## Reading the factory

| question | command |
|---|---|
| overall state | `status` (repos, claimable chain depth, in-flight, ledger, recent laps and stages) |
| one repo | `status --repo SLUG` (`--format json` for scripts) |
| acceptance + security verdicts | `acceptance SLUG --status` (stored PRD, generation, last walk, last security scan) |
| secret readiness | `secrets SLUG` (declared/set/missing — never values) |
| machine slots, merge queue, scheduler mode | `status` (open merge queue + slot usage), `status --format json` (`pools`, `slots`, recent 100 `merge_queue` turns plus every open one), `health` (`pools`, `scheduler_minutes`) |
| what happened | `logs --repo SLUG --tail 300` (receipts: every claim, attempt, gate, revive, pause) |
| what the agent is doing | `session SLUG --follow` (live), `--think` for reasoning text, `--issue N` to pin one |
| the truth about code | `gh pr view`, `gh pr checks`, `gh issue view` |

Things that look wrong but aren't:
- **Session lines.** `▶` is a tool call, `⎸` a result, `⋯ thinking (N chars)`
  a turn, `✔ FINAL` a stage end, and `·` a heartbeat. Minutes of `·` with no
  `⋯` means a stalled stage.
- **Silent receipts.** Machine-mode stages write receipts only when they
  finish, so silence mid-stage is normal. Watch `session`, and check GitHub
  for a fresh PR before calling a lap stuck.
- **`chain: unknown (GitHub probe >5s)`** in status means retry, not
  "nothing to do".
- **A `suspended` machine** is the platform's idle auto-suspend. The next
  attempt resumes it.
- **Machine names.** A lap's machine is `pdf-<slug>-i<issue>-g<lapId>`; it is
  deleted when the lap ends. `cleanup` reaps leftovers. The acceptance family
  uses `pdf-<slug>-i0` (drain-time PRD walk) and `pdf-<slug>-scen-test`
  (scenario bench); the janitor spares a live walk.
- **`waiting for a machine slot … nothing claimed while waiting`** is normal:
  a lap waits up to 14 min (`PDF_SLOT_WAIT_MS`) for a slot, then parks its
  request and the next tick adopts it. `health` / `status --format json`
  shows the pools and the queue.
- **The e2e gate skipping is not a failure.** `acceptance.e2e` on with no
  suite yet means the gate has nothing to run; the first drain-time walk
  authors `state/repos/<slug>/e2e/`.
- **A post-merge regression issue** means the factory re-probed merged main
  and filed one deduped evidence issue. It is report-only; the chain moves on.
- **A merge-queue turn in `rebasing` or `reverifying`** is a lap whose branch
  is being rebased onto newer main and re-verified — not a stuck lap.
  `waiting` means earlier turns are still landing. `status` shows the open
  turns; `status --format json` has the recent 100 turns plus every open one.
- **A penthera comment on a PR** is report-only evidence from the verify-time
  branch scan. Only the post-merge scan of merged main files `[security]`
  issues.
- **A reused PRD PASS is normal.** The walk skips while main is exactly the
  recorded sha and the backlog generation is unchanged (`acceptance SLUG
  --status` shows both). A new backlog or `prd` write bumps the generation,
  so the next drain walks again.

## Lap outcomes

| outcome | meaning | attempt |
|---|---|---|
| `merged` | PR merged, issue closed | — |
| `blocked` | attempts exhausted; GitHub comment with the last error | spent |
| `error` | an unexpected throw (git/gh/network); retried next tick | spent |
| `interrupted` | the process died mid-lap; the next tick reconciles the row | the spent ones carry over |
| `no_action` | the planner found nothing to change; commented on the issue | — |
| `needs_context` | the planner asked a question; issue parked under `factory:needs-info`, row dropped | fresh budget on return |
| `infra_deferred` | machine platform down or at its cap; claim dropped, chain deferred | not spent |
| `billing_hold` | every model in the chain failed on billing (402/401); repo paused | refunded |

Other stops show up only in receipts:
- **Daily ceiling.** `limits.daily_attempts` (default 60) caps implement runs
  per repo per UTC day. Reaching it stops the chain until 00:00 UTC. The
  optional `limits.daily_cost_usd` does the same for recorded model spend
  (one lap can overshoot; the next is refused).
- **Fleet ceiling.** `PDF_FLEET_DAILY_ATTEMPTS` (default off, `0`) caps
  implement runs across **every** repo per UTC day; the receipt is
  `fleet daily attempt ceiling reached: X/Y …`. Only the operator lifts it
  (a `factoryd.env` change + restart).
- **Slot wait / park.** A machine-mode lap waits up to `PDF_SLOT_WAIT_MS`
  (14 min) for a slot; the request then parks and the repo's next tick
  adopts it with its place kept.
- **Connection-blip cooldown.** An attempt that dies within 2 minutes to a
  connection error waits 120 s before the next attempt.

## Ops playbook

| situation | what to do |
|---|---|
| "is it running?" | `doctor`, then `status`. `logs` shows a `scheduler: started N repo tick(s)` line every 15 min (daemon scheduler) or `dispatching N lap(s)` (systemd timer fleet tick) |
| an issue isn't picked up | read the `idle after #N: K open, none claimable — …` receipt. It names each bucket: `untrusted-author` (add the login to `trusted_authors`), `skip-labeled`, `pr-claimed` (a foreign PR says closes #N), `dep-gated` (parents still open), `factory-closed` (ledger says done or blocked) |
| work waits behind `chain budget … spent` or `lap cap (6) reached` | by design; the next tick resumes. `tick SLUG` drains it now |
| `#N` blocked | `status --repo SLUG` (row + `last_error`) → `logs` → match a [failure signature](failure-signatures.md). Fix the cause; the config or scenario write that fixes it also resets the revive fuses, so the issue revives on the next tick |
| FAILURE SUMMARY on an issue | revive stopped (daily cap or stagnation). Read the summary's evidence and classification, fix, then write the fix (epoch reset) or `unblock` |
| start an issue over | `unblock SLUG N --prune`: drops the row, closes the PR, deletes the branch, retires `plan.md` and `findings.md`. Without `--prune` only the row drops; the next lap reuses the plan and continues the existing branch |
| good work blocked by a broken verdict | confirm on GitHub (checks green, diff right), squash-merge it yourself, then `unblock SLUG N --prune` |
| `in_progress` but nothing happening | first rule out a live lap: `session SLUG --issue N`, `gh pr view`. A dead lap is reconciled by the next tick automatically. `unblock --force` only once verified dead |
| `factory:needs-info` on an issue | the planner asked a question in a comment. The author edits the answer into the issue body and removes the label; the next tick claims it with fresh attempts |
| repo paused with `billing hold: …` | every model failed on billing. Read which provider in `logs`. The operator tops up or fixes the key, or you switch models with `config`, then `unpause SLUG` |
| `skipping SLUG: expected secret X not set` | the config declares a product secret the repo lacks. The operator uploads values (`secrets SLUG --file <local.env>`); no lap runs and no attempt is spent until then. `secrets SLUG` shows set/missing |
| `daily attempt ceiling reached` | the chain resumes after 00:00 UTC. To lift it, raise `limits.daily_attempts` with `config` (applies at once) |
| `lap #N DEFERRED — platform unavailable` | the machine platform is down or at its cap. No attempt is spent; it self-heals. `pause SLUG` if you want quiet; report if it lasts > 1 h |
| `snapshot … not found` / `base alias "shared-base" has no <platform> snapshot` | the repo points at `shared-base` but that platform's dev base was never baked, or a literal snapshot name is wrong. Operator: `dark-factory base ensure --platform <p> --yes --wait` (or `base bake --platform <p> --name factory-dev-<p>-r1 --wait`), then `base list`; server-side fallback `foreman base bake`. For a one-off, point `env.<platform>.snapshot` at a literal snapshot |
| only `[discovery]` issues running | policy: major discoveries drain first; minor ones wait for the roadmap. `gh issue list -R REPO --label discovery` shows the split. Discovery laps never file new discoveries |
| reviewer findings not filed | `discoveries SLUG` lists them; `discoveries SLUG --file yes` files deduped issues (see CLI quirks) |
| stop a repo | `pause SLUG`; an in-flight lap finishes. `unpause SLUG` to resume. A manual pause overwrites a billing-hold reason |
| remove a repo | there is no remote verb. `pause` it, then hand the operator the offboarding step |
| leftover machines or disk | `cleanup`: deletes orphaned lap machines, kills pi workers older than 2 h, prunes dependency caches in blocked worktrees |
| change models, provider down | `models`, then `config SLUG --json '{"models":{…}}'`; it applies from the next lap |
| `fleet daily attempt ceiling reached` | the fleet-wide implement ceiling (`PDF_FLEET_DAILY_ATTEMPTS`, default off) is spent for today (UTC). The operator lifts/raises it in `factoryd.env` and restarts; the per-repo ceiling is `limits.daily_attempts` |
| `a tick is live for SLUG (repo lock held)` from `bake` / `acceptance` / `security-scan` / `prove-gates` / `scenario --test` | those verbs need an idle repo (HTTP 409, a conflict not a fault). Wait for the tick to settle (`status --repo SLUG` shows `in_flight`) and retry |
| a lap sits in the merge queue (`waiting`/`rebasing`/`reverifying`) | normal in parallel mode: one landing at a time per repo, each on the current main. `status` shows open turns, `status --format json` the recent 100 turns plus every open one. A dead process's turn is closed by the next tick's reconciliation; a rebase conflict routes back to the lap as a repair |
| `waiting for a machine slot … parked` | normal queueing: the lap waits up to 14 min, then parks; the next tick adopts the request. `health` shows pools. Pool caps are operator env (`PDF_POOL_<PLATFORM>`), not repo config. Only `pause` stops the repo |
| security findings keep re-filing after a human closed one | close it **with the `wontfix` label** — a bare close is the factory's own fix signal, so it re-files. Create the label if the repo removed it (`gh label create wontfix`). A repo whose tracker must stay private sets `acceptance.security_public:false` (the scan still runs and receipts) |
| `[prd-gap]` / `[security]` / `minor` issues | factory-authored deferred classes. Major `[prd-gap]` and `[security]` findings are product work; `minor` waits until no product issue is claimable. The drain-time walk runs only when every open issue is one of these |
| `acceptance walk: not run — no prd.md stored` | slice a backlog (`backlog … --create` stores the PRD) or `prd SLUG --prd-file F`, then rerun |
| `acceptance walk: not run — no runtime scenario configured` | the walk needs `scenario.runtime`; write it in Stage 3 of onboarding |
| `daily acceptance cap (2) reached` | automatic walks are capped at 2/UTC day; a manual `acceptance SLUG` bypasses the cap (still needs an idle repo) |
| `[e2e] …` in verify findings | the authored browser suite failed — a real gate failure routed into the repair loop. The suite lives server-side (`state/repos/<slug>/e2e/`); the implementing agent must not edit it |
| `security scan … penthera` missing or unparsable | the scan fails closed and files nothing. The operator installs the toolchain (`host-tools` / `shared-base`); a malformed report is a scanner problem, not a product finding |
| `host-tools failed` | the VPS browser/scanner install failed (sudo/apt/network/browser download). Operator-run; report the tail |
| post-merge regression issue | the factory re-probed merged main after a merge and filed one deduped evidence issue. Report-only; the chain continues |
