# Code quality — the structure gate, module budgets and the ratchet

Status: implemented 2026-12-14. The behavioral gates prove a lap works; this
layer proves it left the codebase navigable. It exists because a real factory
product (`prymal-farm-system`) grew `server/src/app.ts` from **533 lines in
the walking skeleton to 16,143 lines across 72 commits in three days** — every
lap followed the existing pattern, the reviewer could not reject a locally
clean append, and verify only looked at behavior. Nothing in the old loop
rewarded a seam.

The fix has three parts, in order of strength:

1. **A deterministic gate in verify** — changed-file line budgets with a
   ratchet. This is the enforcement.
2. **Plan / implement / review contracts** — the planner must produce a module
   plan and a structure impact; the implementer must not grow an over-cap
   file; the reviewer treats structural growth as HIGH. This is the steering.
3. **A shipped `software-engineering` skill + the repo's module map** — the
   pattern to copy, so the next lap does the right thing without being told.
   This is the teaching.

The gate judges the **diff**, never the whole repo. A legacy god file does not
freeze work; it just may not get worse.

## The policy

```jsonc
"quality": {
  "enabled": true,
  "soft_file_lines": 400,       // warn only (receipts/evidence)
  "max_file_lines": 800,        // hard cap for a source file
  "max_new_file_lines": 800,    // hard cap for a source file the diff CREATES
  "max_test_lines": 1500,       // tests are append-heavy by nature
  "exempt": ["**/dist/**", "**/vendor/**", "**/*.d.ts", "..."]  // optional override
}
```

Omit the block to use exactly these defaults. The defaults live in
`src/structure.ts` (`DEFAULT_QUALITY`), are validated at config write time
(`src/config.ts`), and are exposed to the dashboard's safe settings subset.
`quality.enabled:false` is the explicit escape hatch for a legacy repo that
cannot be gated yet — say what it costs: the factory will keep appending to
the god file.

Generated, vendored, minified, lock, migration, fixture and data files are
exempt by default. The gate only measures extensions it recognizes as code;
an unknown extension is data/tooling output, not a module.

## How the gate decides

For every changed path in `git diff base...head`, the gate gets the base and
head line counts from git (not the worktree, so it judges the pushed branch in
every execution mode) and applies:

| change | result |
|---|---|
| new source file > cap | **fail** — a new file has no legacy |
| file under the cap grows past it | **fail** — crossing the cap |
| file already over the cap grows | **fail** — the ratchet |
| file already over the cap shrinks or stays flat | pass (warning: keep extracting) |
| existing file under the cap | pass (soft warning over `soft_file_lines`) |
| test file over `max_test_lines` | same rules with the test cap |
| deleted file | pass |
| binary / absent path | skipped, never guessed |
| rename (`git diff -M`) | before = old path, after = new path; the ratchet applies |

The failure text names the file, its current size, the delta and the cap, and
the repair text names the shape of the fix: **extract the behavior into the
module that owns it and leave the entrypoint a caller; split by
responsibility, never by line count.** The finding enters the existing repair
loop with the other gate failures, so the implementer sees it in the next
attempt. A git read error fails closed (the lap cannot merge an unjudged
diff).

The gate runs in `runVerify` for every mode — host/compose use the issue
worktree (`HEAD` vs `origin/<base>`), machine modes use the fetched branch in
the source checkout (`origin/factory/issue-<n>` vs `origin/<base>`) under the
source lock. The result is recorded in the attempt's verify evidence sidecar
(`structure: {pass, summary, files}`), the verify-green receipt, and the
review prompt's deterministic-results section.

### Why a ratchet instead of an absolute cap

A repo that already has a 16k-line file would fail every lap that touches it,
and the factory would be blocked until a human split it. The ratchet makes the
file monotonically non-increasing: a feature lap must extract its new behavior
into a module and may leave the old file exactly as large; a refactor lap
shrinks it. That is the smallest rule that stops the bleeding without stopping
delivery. A new file is different: it starts under the cap or it does not land.

## The prompt contracts

- **Plan** (`src/stages/plan.ts`): the plan skeleton now has a
  `## Module plan` (file → responsibility → expected line count → depends on)
  and a `## Structure impact` (what grows, what shrinks, which boundaries
  move). The planner must name every touched over-cap file and say how the
  plan keeps it flat or shrinks it; a plan that grows one is a defect. The
  numeric budget is injected from the repo's `quality` block.
- **Implement** (`src/stages/implement.ts`): check `wc -l` before touching a
  file; if it is over the cap, extract first. New behavior goes in the module
  that owns it. A structure-gate finding is an explicit exception to "no
  drive-by refactors": the extraction is the required fix.
- **Review** (`src/stages/review.ts`): structure-budget violations are HIGH
  and reject — a new god file, a crossing, or net growth of an over-cap file.
  A file owning several unrelated responsibilities is HIGH even under the cap.
  Inherited debt in untouched code is a DISCOVERY, not a finding. The older
  "simplify lens" (one-caller abstraction, needless indirection) stays
  MEDIUM and non-gating: over-structure and under-structure are different
  failures.
- **Slicer** (`src/slicer.ts`): the repo-root `AGENTS.md` committed at
  onboarding is the architecture baseline; the first issue builds its walking
  skeleton to match it (thin entrypoints, domain modules) and updates it only
  where reality diverges. Missing `AGENTS.md` (legacy repo) is created by the
  first issue with the module map. Every issue body carries an
  `## Architecture` section naming the owning module, the entrypoints that
  stay thin, and the boundaries to create or respect.
- **Onboarding (`AGENTS.md`)** (`src/agents-doc.ts` + the dark-factory
  onboarding skill Stage 2c): the onboarding agent authors `AGENTS.md` from
  the repo + PRD using the create-rules phases (stack, verified commands,
  module map, conventions, testing, environment names only, Do/Don't) and
  validates it with `dark-factory agents SLUG --lint --file AGENTS.md` before
  committing it. The file is injected into every plan/implement/review/
  acceptance brief; changes to module boundaries update it in the same diff.
- **Runtime context** (`src/runtime-context.ts`): every non-acceptance stage
  sees the budget and the ratchet in its where-am-I brief, and is told to
  consult the `software-engineering` skill.

## The skill and the repo contract

`pi-skills/software-engineering/SKILL.md` ships into every lap through the
same channel as the UI router and acceptance skills. It covers the law (module
boundaries, dependency direction, deep modules), the budgets, the safe
splitting playbook, smells, stack recipes (Fastify/Express, React, Python, Go,
games), and how to review structure.

The durable, repo-specific part is `AGENTS.md` (older repos may carry the same
rules in `CLAUDE.md` / `docs/ARCHITECTURE.md`, which the reader falls back to).
Onboarding commits it before the first lap; every stage prompt receives its
content (capped at 12,000 chars) in the runtime brief, so every later lap
inherits the repo's own pattern instead of inventing one — or copying the
first bad one. A planner, implementer or reviewer that finds the module map
stale updates `AGENTS.md` in the same change.

## Retrofit playbook for a repo that already has a god file

1. Land the gate first. Existing over-cap files may not grow; new files must
   start under the cap.
2. Write the module map (`AGENTS.md` / `docs/ARCHITECTURE.md`) and a refactor
   epic: one seam per issue, ordered by ownership (auth, then one domain at a
   time), dependencies where a later seam needs an earlier one.
3. Each refactor lap **moves** code: same URLs, exports, guards, registration
   order and behavior; run the existing suite. The ratchet should show the
   god file shrinking and the new module arriving under the cap.
4. Add/extend tests before moving a seam if the suite is thin; a move without
   behavior coverage is a gamble, not a refactor.
5. Do not big-bang rewrite. One seam per lap keeps review, blame and rollback
   tractable, and the factory can deliver it unattended.

## What this does not do

- It does not measure function length, cyclomatic complexity or duplication —
  those need language-aware analysis and are left to the skill, review and the
  repo's own linters. Line count is a cheap, language-agnostic proxy for "this
  file owns too much."
- It does not force a split when a large file is genuinely a generated table,
  a vendored parser or a protocol definition: those are exempt (and a manual
  exemption needs a reason in the config review).
- It does not retroactively fix a repo. It stops new growth and forces the
  files a lap touches to improve; the refactor backlog is how the rest gets
  fixed.

## Tests

`test/structure.test.ts` covers the pure policy (new/crossing/over-cap
ratchet, test cap, exemptions, globs) and the git gate against a real
repository (created, modified, deleted, renamed, binary, generated). The
config validation lives in `test/config.test.ts`; the prompt contracts are
pinned in the plan/review/slicer/runtime-context tests; the shipped skill is
pinned in `test/skills.test.ts`.
