# CLI reference

Every verb takes `--help`. Exit codes: 0 ok, 1 error or failed verdict, 2 usage.

| verb | effect |
|---|---|
| `setup URL KEY` / `where` | store / show the connection |
| `health` / `doctor [--format json]` | open liveness / auth + readiness sweep. `health` is raw JSON: scheduler mode (`scheduler_minutes`), machine-slot `pools`, base aliases, web-tools and docker-cloud readiness. `doctor` prints the scheduler mode, slot usage and any open merge-queue turns |
| `models [--format json]` | live provider roster (read-only; add/edit providers from the dashboard or the operator `POST /models/providers` route — see [server-side.md](server-side.md#model-admin-add-a-provider-or-model)) |
| `status [--repo SLUG] [--raw \| --format json]` | ledger, laps, stages, chain depth. The human view also shows per-repo readiness, the open merge queue and slot usage; `--format json` additionally carries the recent 100 `merge_queue` turns plus every open one, `acceptance`, `secrets`, `pools` and open `slots` |
| `logs [--repo SLUG] [--tail N] [--format json]` | receipts (default 200 lines) |
| `session SLUG [--follow] [--think] [--issue N]` | rendered agent session; follow reconnects every 5 s, server caps a stream at 4 h |
| `onboard OWNER/NAME` | **writes** config + scenario templates + ports; `env.mode` lands as `host`. Then: config → `design` (commit `DESIGN.md`) → `agents` (commit `AGENTS.md`) → scenarios → backlog → tick |
| `config SLUG [--json PATCH]` | read effective config / **write** a deep-merge patch. Switching to a machine mode warns when `shared-base` has no snapshot for it — `base ensure --platform P` fixes that |
| `scenario SLUG runtime\|holdout --file F [--lint] \| --dump \| --test [--branch B]` | **write** / validate / print / run without a lap. `--test` needs the repo idle; `instabox` uses a throwaway machine, every other mode runs the product in a temp worktree **on the VPS** |
| `prove-gates SLUG` | plant every probe on a 200-stub; exit 1 if gates are dead. Needs the repo idle (repo lock) |
| `discoveries SLUG [--file yes]` | list harvested findings / **file** issues |
| `backlog SLUG --prd-file F [--max N] [--create]` | **spends tokens** to slice; `--create` files issues and stores the PRD as the acceptance contract (bumps the generation) |
| `tick SLUG` | **spends tokens**: start a lap now |
| `pause SLUG` / `unpause SLUG` | stop / resume a repo's ticks |
| `unblock SLUG N [--prune] [--force]` | drop the ledger row (± close PR, delete branch) |
| `cleanup` | orphaned machines, stale workers, caches |
| `prd SLUG --prd-file F` | **writes** the stored PRD the acceptance walks judge (no slicing; bumps the generation) |
| `design SLUG --prd-file F [--notes TEXT] [--out F]` | **spends tokens**: draft the repo-root `DESIGN.md` from the PRD with the plan model; validates against the UI gate rules; `--out` writes it locally |
| `design SLUG --lint --file F` | validate an edited `DESIGN.md` against the same rules as verify (no model call, no write); exit 1 lists missing sections/values |
| `agents SLUG --lint --file F` | validate the repo-root `AGENTS.md` operating manual against the onboarding rules (required sections, concrete commands, no placeholders/secrets, size budget); no model call, no write; exit 1 lists what to fix |
| `secrets SLUG` | names the config declares + which are set/missing — **never values** |
| `secrets SLUG --file F` | **writes**: replace the repo's `secrets.env` from a LOCAL env-file (`KEY=VALUE` lines); the response counts names only |
| `acceptance SLUG [--status]` | **spends tokens**: run the drain-time PRD walk now (files `[prd-gap]` issues); exit 1 when the walk fails. Needs the repo idle and a stored PRD + runtime scenario. `--status` reads the verdicts without running |
| `security-scan SLUG` | penthera scan of merged main; findings at/above the floor **file** `[security]` issues and exit 1. Needs the repo idle and penthera installed (`host-tools` / `shared-base`) |
| `host-tools` | install/verify the host browser + scanner toolchain (once per VPS; passwordless sudo needed — otherwise operator-run) |
| `base list` | shared base aliases → per-platform snapshots + live bake jobs |
| `base bake --platform P --name N [--seed V] [--seed-kind K] [--alias A] [--wait]` | **spends cloud time**: start a server-side dev-base bake; `--wait` polls |
| `base ensure --platform P [--alias A] [--name N] [--yes] [--wait]` | no-op when the alias (default `shared-base`) already maps P; otherwise explains and **only bakes with `--yes`** |
| `bake SLUG [--from BASE] [--name SNAPSHOT] [--wait]` | **spends cloud time**: server-side per-repo golden-snapshot bake. Needs the repo idle (repo lock); a `shared-base`/alias boot saves `<slug>-base` and switches the config, a literal enriches it in place |

CLI quirks (v0.1.9):
- **`-f` does not follow.** Use `--follow`.
- **`--file` takes a value.** On `discoveries`, write `--file yes`.
- **Warnings and graph problems aren't printed.** `config --json` hides
  roster warnings, and `backlog` hides `graph_problems`.
- **Long verbs need an idle repo.** `bake`, `acceptance`, `security-scan`,
  `prove-gates` and `scenario --test` take the repo lock; while a tick is
  live they answer `a tick is live for SLUG (repo lock held)` as **HTTP 409**
  (a conflict, not a server fault). `status --repo SLUG` shows `in_flight`;
  wait or run them after the tick settles.
- **`status` JSON is the deep view.** The human view shows the open merge
  queue, slot usage and per-repo readiness; `status --format json` adds the
  recent 100 turns plus every open one and every open slot request (or use
  `acceptance SLUG --status` / `secrets SLUG`).
- **One bake at a time.** `base bake` serializes per platform and `bake` per
  repo (pidfile); a second answers 409 / `a bake is already live` — `base
  list` shows the running job.

## Per-repo secrets

The config declares NAMES (`"secrets": ["STRIPE_KEY"]`); values live server-side in
`state/repos/<slug>/secrets.env` (600, excluded from backups/snapshots) and are injected
into that repo's stages and scenario runs only. The agent NEVER handles a value:

1. declare the names via `config SLUG --json '{"secrets":[...]}'` (a write — get a yes);
2. have the operator run `secrets SLUG --file <local.env>` themselves, or hand them the
   exact command to run;
3. confirm with `secrets SLUG` (names + set/missing only) and `logs --repo SLUG`.

A declared name that is unset makes ticks skip the repo — the receipt names it and repeats
the fix command. Accepted file shape: `KEY=VALUE` lines, `#` comments, one pair of
surrounding quotes stripped, no duplicate names; `GITHUB_TOKEN`, `TINYFISH_API_KEY`,
`DOCKER_PAT`, `FACTORY_API_KEY`, `PATH`, `HOME`, `USER`, `SHELL`, `PWD`, `ENV`, `BASH_ENV`,
`NODE_OPTIONS`, `NODE_PATH`, `PYTHONPATH`, `PYTHONSTARTUP`, `RUBYOPT`, `PERL5OPT` and the
`PDF_`/`PI_`/`GIT_CONFIG_`/`LD_` prefixes are reserved and rejected (`GIT_LFS_TOKEN` is
fine — only `GIT_CONFIG_` is factory plumbing).
