# Design decisions — every wound answered structurally

The factory replaced an Archon-based engine that kept wedging; every failure class of that
era is answered here structurally — by mechanism, not by prompt:

| Old wound | Mechanism in this factory |
|---|---|
| Already-delivered issues re-claimed forever | **SQLite claim ledger** — intake only picks issues with no row (or a crashed `in_progress` row below the attempt cap). Labels only gate intake (`skip_labels`, `factory:needs-info`); claim state never lives in them. |
| Hung laps / silent streams | Every stage is a **one-shot subprocess with a wall-clock watchdog**; kill = kill the process group (setsid). Timeouts are generous and per-stage (`plan_minutes` / `implement_minutes` / `review_minutes`) — they exist to break hangs, not to throttle work. |
| Orphaned workers needing targeted kills | Every repo tick is its own process holding its repo's pidfile; a dead holder's lock is reclaimed. Each stage runs in its own process group with a watchdog. `foreman cleanup` kills `pi --mode json` processes older than 2h, and the machine janitor (every scheduler pass) deletes lap machines whose issue has no live lap. |
| Worktree/session reuse confusing resumed runs | One worktree per issue (created at first implement, deleted at merge), reused only within that issue's repair loop. Every stage is a fresh process reading current disk truth — there is no cached-node replay to poison. |
| Structured output failures / "turn off thinking" | **No schema-valid JSON is ever demanded from a model.** All structure is Pi tool calls and text; verdicts are parsed leniently with up to five re-asks, then fail closed. |
| False-green traveling two gates | Green = `git diff` vs base + `gh pr checks` + black-box scenario probes. The `["*"]` CI gate is **fail-closed for repos with active workflows**: no check-run within `merge.ci_grace_seconds` (default 600) fails the lap, so a queued/cancelled Actions run can never be mistaken for "no CI"; only a repo with no active workflows passes ungated (disabled workflows count as no CI, and the repo-level count means a PR adding the first workflow is ungated for that lap). Agent self-report is never a gate; lockfile-only changes don't count. |
| Model bindings frozen at dispatch | Models are chosen **fresh from config at every spawn**, with a per-stage fallback chain (provider errors fail over; timeouts don't — a hung stream is a host problem). |
| Unattended permission prompts | JSON mode has no ask-path; tools are allowlisted per stage (`plan_tools` has no edit/write; in machine mode the stage driver also resets the clone after plan and review). |
| Stale-memory API claims | Lap agents carry **web grounding** (TinyFish `web_search` + `web_fetch`, on by default, per-repo toggleable) and are prompted to verify external API/endpoint/version claims against current docs before acting on them; fetched pages are injected as untrusted data, never instructions. |
| Unanswerable issues eating laps | The planner may escape with **`INSUFFICIENT_CONTEXT: <question>`** for missing product decisions: the question (plus the defaults it would have assumed) is posted on the issue and parked under the `factory:needs-info` label until a human edits the answer into the body and drops the label. Technical choices are never an escape — the planner decides and records them. |
| Crash mid-lap = lost issue forever | **Reconciliation pass** every tick: a delivered-but-unbooked merge is detected from merged PRs and closed out; a crashed lap at the attempt cap is marked blocked and notified; a crashed lap below cap is resumable with its persisted `plan.md`. A lap whose process died is closed as `interrupted` and its issue gets that as `last_error`. A lap that throws (a failed push, a GitHub API error) books the error and the phase it died in like any failed attempt, and its issue waits for the next tick instead of being re-picked inside the same outage. |
| ClinePass weekly cap killing ~13 laps / unbounded spend | Provider keys fan over the **key router** (see docs/keyrouter.md). A stage whose every model (base and each fallback) failed on a provider `402` (out of credit) or `401` (bad key) is a **billing hold**: the attempt is refunded, the repo pauses itself with the reason in its `paused` marker, and every later tick's skip receipt repeats it until someone runs `unpause`. One model failing for another reason (a 500, a cooling key pool) makes it an ordinary failed attempt, because that can clear on its own. A per-repo **daily ceiling** (`limits.daily_attempts`, default 60 implement attempts per UTC day, counted from the ledger so revives and unblocks cannot reset it) stops a runaway chain until the next UTC day. An optional dollar ceiling (`limits.daily_cost_usd`, summed from pi's recorded stage cost; fleet-wide `PDF_FLEET_DAILY_COST_USD`) does the same for spend — one lap can overshoot it, the next is refused. |
| Product credentials had no home (factoryd.env pollution, every tick child inherited them) | **Per-repo secrets**: names in `config.json` (`secrets: [...]`), values in `state/repos/<slug>/secrets.env` (600, git-ignored, excluded from backups and snapshots). Values are read at spawn time and injected only into THAT repo's declared stages (`secrets_stages`, default implement + acceptance) and scenario runs — host/compose via the `agentEnv` overlay, machine lanes via `buildMachineEnvFile`, in-box scenarios via the command prefix. Config is the contract: an undeclared line is status-visible but never injected. Bootstrap/script env files (clone, fetch, rebase) share the machine env channel and still receive the declared values; no plan/review agent stage does unless `secrets_stages` opts it in. A declared name that is unset gates intake with a receipt instead of burning attempts; no read surface (status, doctor, receipts) ever carries a value. |
| God files grew lap after lap (prymal `server/src/app.ts`: 533 lines in the walking skeleton → 16,143 lines across 72 commits in three days) | **Structure gate in verify**: every changed code file is judged from git against the repo's `quality` line budgets with a ratchet — a new file over the cap fails, a file crossing the cap fails, and an already-over-cap file may shrink or stay flat, never grow. Findings route into the existing repair loop. The planner must write a `## Module plan` and `## Structure impact`; the reviewer treats structural growth as HIGH (the old simplify lens stays non-gating); the slicer's first issue writes `AGENTS.md`/`docs/ARCHITECTURE.md` with the module map and thin entrypoints; and the shipped `software-engineering` skill teaches the seam-level split. Line count is a proxy for "this file owns too much" — cheap, language-agnostic, and enforceable; function length/complexity stay with review and the repo's linters. |
| UI slop passed every gate (marginalia + prymal built after the UI router shipped: no Tailwind/library, unstyled controls, 5,656-line App.tsx, one-page pile; `ui` skill opened once in 200+ laps, `web-design-guidelines` never) | **UI contract + visual gate** (`docs/ui-quality.md`): required skills are selected deterministically and their full `SKILL.md` bodies are inlined into plan/implement/review/acceptance prompts (Pi's catalog remains the fallback). The slicer forces a Tailwind + approved-library design foundation (`components.json`, `docs/UI_LIBRARY.md`). verify's ui gate rejects frontend diffs missing Tailwind, the ledger or `components.json` (React/Next); its visual gate captures desktop + 390×844 screenshots in the runtime window (even without an e2e suite) and fails closed if none; review must inspect them and emit `VISUAL: PASS|FAIL`, and tick rejects an APPROVE without `VISUAL: PASS`. `ui.enabled=false` is the legacy opt-out. |

**Scoped control-plane keys.** The dashboard's `DASHBOARD_API_KEY` is not a second fleet key. It cannot write a full repo config or a scenario (both reach host code execution through `pi.binary`, `pass_env` or a start command), and a provider edit that references an env-var key must stay on a host an existing provider already binds that key to — creating the first key→host binding requires the operator key. The dashboard **may create** a provider, but only with a literal inline `apiKey` and an id that is neither a pi built-in nor present in `auth.json` (pi resolves those credentials before models.json), and the id must not be one `pi --list-models` already reports as available. Env references, keyless/OAuth providers, `!command`/`$VAR` keys and changes to an existing provider's `baseUrl` stay operator-only. The smoke child runs with `agentEnv` plus one allowlisted env reference, never the daemon environment.

A dashboard-created provider's `baseUrl` decides where later stage prompts go. By default the scoped key may choose any HTTPS host: the dashboard already sits behind an auth layer and renders full agent sessions (prompts, code, tool results), so a dashboard session can read that content anyway; the new capability is which host a new stage talks to, not access to otherwise-hidden content. This is an accepted risk. An operator who wants to fix the set of hosts can set `PDF_MODEL_HOSTS` (comma-separated hostnames; a leading "." matches a subdomain suffix) in `factoryd.env` — a scoped create must then match it, while the operator key stays unrestricted. The dashboard can still change the safe settings subset (including spend ceilings) and lint scenarios; the CI gate (`merge`), provider host bindings and env-referenced keys stay operator-only.

Blocked issues (attempt cap exhausted, default 3) get a GitHub comment with the failure receipt,
the last error, and the exact unblock command. Later ticks auto-revive a blocked issue with a
fresh attempt budget and a fresh plan: the plan that failed is retired (renamed, kept for
forensics), and the new planner and the first implement attempt both see the last round's
findings, which are saved per issue in `findings.md`. Two fuses bound the revives: at most 3 revives per issue per day, and none once
the same failure signature has blocked 3 rounds in a row (a summary comment then asks for a
human). A config or scenario write resets both fuses. `unblock --prune` retires the plan and
the findings too, so the issue starts over. `factory:needs-info` parks are not
auto-revived: intake skips them until a human answers in the issue body and removes the label,
then the next tick claims the issue with a fresh attempt budget.

## Ordering & concurrency (by design)

A repo's backlog is a dependency chain: the slicer writes `Depends on: #n`, and a lap takes the
repo's **oldest claimable issue** — one whose deps are all closed by merged PRs. Laps inside a
repo run strictly one at a time: a merge re-intakes at once, so a tick chains up to 6 laps per
repo inside a 12-minute budget (`PDF_CHAIN_BUDGET_MS`), re-syncing main before each, and the
next tick takes the rest. When the chain stalls on a block, the tick waits 10 minutes once
(`PDF_REVIVE_COOLDOWN_MS`) and tries one revive before it ends. Repos run concurrently with each
other (`--concurrency N` / `PI_FACTORY_CONCURRENCY` caps cross-repo parallelism; default
unlimited). The previous factory's runs supplied the evidence for this shape: serial delivery
shipped 11 of 12 issues in perfect order with zero conflicts, while concurrent branches produced
mid-flight union-merges, a stranded never-delivered branch, and cross-worktree import
contamination.

Serial stays the default. `scheduling.parallel` (machine modes only) runs independent issues
at once and answers each of those failures structurally: one merge at a time per repo, each
on a branch rebased onto the current main and re-verified there (no union-merges, nothing
stranded), every lap in its own machine (no shared worktrees), and a rebase conflict routed
back to the lap as a repair, then a re-plan. Machine slots are leased fleet-wide by priority
before any claim. See [parallel-mode.md](parallel-mode.md).

Model bindings are read fresh at each spawn, so provider switching never wedges in-flight work;
the SQLite ledger is WAL and single-writer-per-process-safe; per-repo git operations
(fetch/worktree add/worktree remove) are mutexed even under manual concurrency.
