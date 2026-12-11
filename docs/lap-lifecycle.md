# Lap lifecycle

Each repo works its claimable issues one lap at a time, oldest first, through six steps:
**intake**, **plan**, **implement**, **verify**, **review** and **merge**. Plan, implement and
review are model-call stages; intake, verify and merge are deterministic, and every gate
between them passes on git truth, GitHub checks or black-box probes — never an agent's
self-report.

A merge (or a block) re-intakes at once, so one tick chains up to 6 laps per repo inside a
12-minute budget (`PDF_CHAIN_BUDGET_MS`), re-syncing the source checkout to main before each
chained lap; whatever remains resumes on the next tick. When the chain stalls on a block, the tick waits
10 minutes once and tries one revive. Strict one-at-a-time order inside a repo is what keeps
main conflict-free.

Machine-mode laps lease a machine slot from the fleet's allocator **before** intake claims
an issue (priority with aging; see [parallel-mode.md](parallel-mode.md)). A repo with
`scheduling.parallel` runs up to `max_lanes` laps at once, each on an issue whose
dependencies are closed, longest chain first, and lands them through a merge queue (step 6).

## Lifecycle (one lap)

1. **Intake** — deterministic: oldest open issue with no ledger row, opened by a trusted author
   (the repo owner, the factory's own gh account, or the config's `trusted_authors`), no
   foreign PR claiming it, no unmet `Depends on: #n`, none of `skip_labels` (or the factory's
   `needs-info` label). Before any claim, a repo declaring product secret NAMES it has not
   set in `state/repos/<slug>/secrets.env` is skipped with a receipt naming them — no
   attempt is spent on a product that cannot boot (`dark-factory secrets <slug> --file`).
   The skip runs before the reconciliation pass, so a delivered-but-unbooked merge waits
   until the secret is provided (one tick's delay, never a merge lost).
2. **Plan** (planner model, read-only by contract; runs in the lap's machine for every
   machine mode — instabox, boxd, daytona, e2b, instavm, docker-cloud — on the VPS for host-mode repos) — writes `plan.md` in a fixed skeleton (approach with
   rejected alternatives, assumptions, repo patterns to mirror with `file:line` citations, files
   to change, anchored steps, validation, out-of-scope). Escapes: `NO_ACTION: <reason>` for
   tracker/meta issues; `INSUFFICIENT_CONTEXT: <question>` when a product decision is missing: the question (plus the defaults it would have assumed) is posted on the issue, parked under `factory:needs-info`, and answered by a human in the issue body.
3. **Implement** (implementer model, full tools, in the issue's worktree or machine) — must
   commit everything and push `factory/issue-<n>`; the PR is opened by the foreman, not the
   agent.
4. **Verify** — deterministic only: clean tree, real commits vs base, required CI checks,
   **runtime scenario** and **holdout scenario** (adversarial, second port) run black-box from
   files that live **outside the repo** so the agent can never tune against its own acceptance.
   The CI gate is fail-closed: a repo with `required_checks: ["*"]` and at least one **active**
   Actions workflow must produce a check-run within `merge.ci_grace_seconds` (default 600) or
   the lap fails; only a repo with no active workflows passes ungated. `[]` disables the gate.
   The workflow count is repo-level (default branch), so a PR that introduces the repo's first
   workflow stays ungated for that lap; the next lap sees it. The authored suite's screenshots
   (failed-test artifacts plus the green-run success tour) are stored outside the repo and
   rendered in the PR evidence comment ([acceptance.md](acceptance.md), visual evidence).
5. **Review** (reviewer model, read-only) — `VERDICT: APPROVE|REJECT` with an evidence bar:
   unproven findings are silence, one unmet acceptance criterion is a reject. Rejection routes
   the findings back into the next implement attempt (repair loop, bounded by the attempt cap;
   findings must be dispositioned — fixed or declined with a reason).
6. **Merge** — squash, close the issue, delete the worktree, close the ledger row, receipt.
   In parallel mode the merge waits its turn in the repo's merge queue. If main moved since
   verify, the foreman rebases the branch in the lap's machine and re-runs verify before
   merging. A first rebase conflict goes back to implement as findings (a free attempt); a
   second one retires the plan and re-plans on the fresh main.
   In machine modes the lap's machine is deleted when the lap ends, whatever the outcome.
