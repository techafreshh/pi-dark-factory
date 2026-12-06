# Operating the factory

## Reading the factory

| question | command |
|---|---|
| overall state | `status` (repos, claimable chain depth, in-flight, ledger, recent laps and stages) |
| one repo | `status --repo SLUG` (`--format json` for scripts) |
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
  deleted when the lap ends. `cleanup` reaps leftovers.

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
  per repo per UTC day. Reaching it stops the chain until 00:00 UTC.
- **Connection-blip cooldown.** An attempt that dies within 2 minutes to a
  connection error waits 120 s before the next attempt.

## Ops playbook

| situation | what to do |
|---|---|
| "is it running?" | `doctor`, then `status`. `logs` shows a `scheduler: started N repo tick(s)` line every 15 min |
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
| `snapshot … not found` / `base alias "shared-base" has no <platform> snapshot` | the repo points at `shared-base` but that platform's dev base was never baked, or a literal snapshot name is wrong. Operator: `foreman base bake --platform <p> --name factory-dev-<p>-r1`, then `foreman base list`; for a one-off, point `env.<platform>.snapshot` at a literal snapshot |
| only `[discovery]` issues running | policy: major discoveries drain first; minor ones wait for the roadmap. `gh issue list -R REPO --label discovery` shows the split. Discovery laps never file new discoveries |
| reviewer findings not filed | `discoveries SLUG` lists them; `discoveries SLUG --file yes` files deduped issues (see CLI quirks) |
| stop a repo | `pause SLUG`; an in-flight lap finishes. `unpause SLUG` to resume. A manual pause overwrites a billing-hold reason |
| remove a repo | there is no remote verb. `pause` it, then hand the operator the offboarding step |
| leftover machines or disk | `cleanup`: deletes orphaned lap machines, kills pi workers older than 2 h, prunes dependency caches in blocked worktrees |
| change models, provider down | `models`, then `config SLUG --json '{"models":{…}}'`; it applies from the next lap |
