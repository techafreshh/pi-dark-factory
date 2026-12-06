# CLI reference

Every verb takes `--help`. Exit codes: 0 ok, 1 error or failed verdict, 2 usage.

| verb | effect |
|---|---|
| `setup URL KEY` / `where` | store / show the connection |
| `health` / `doctor [--format json]` | open liveness / auth + readiness sweep |
| `models [--format json]` | live provider roster |
| `status [--repo SLUG] [--raw \| --format json]` | ledger, laps, stages, chain depth |
| `logs [--repo SLUG] [--tail N] [--format json]` | receipts (default 200 lines) |
| `session SLUG [--follow] [--think] [--issue N]` | rendered agent session; follow reconnects every 5 s, server caps a stream at 4 h |
| `onboard OWNER/NAME` | **writes** config + scenario templates + ports; `env.mode` lands as `host` |
| `config SLUG [--json PATCH]` | read effective config / **write** a deep-merge patch |
| `scenario SLUG runtime\|holdout --file F [--lint] \| --dump \| --test [--branch B]` | **write** / validate / print / run without a lap |
| `prove-gates SLUG` | plant every probe on a 200-stub; exit 1 if gates are dead |
| `discoveries SLUG [--file yes]` | list harvested findings / **file** issues |
| `backlog SLUG --prd-file F [--max N] [--create]` | **spends tokens** to slice; `--create` files issues |
| `tick SLUG` | **spends tokens**: start a lap now |
| `pause SLUG` / `unpause SLUG` | stop / resume a repo's ticks |
| `unblock SLUG N [--prune] [--force]` | drop the ledger row (± close PR, delete branch) |
| `cleanup` | orphaned machines, stale workers, caches |
| `prd SLUG --prd-file F` | **writes** the stored PRD the acceptance walks judge (no slicing; bumps the generation) |
| `secrets SLUG` | names the config declares + which are set/missing — **never values** |
| `secrets SLUG --file F` | **writes**: replace the repo's `secrets.env` from a LOCAL env-file (`KEY=VALUE` lines); the response counts names only |
| `acceptance SLUG [--status]` | **spends tokens**: run the drain-time PRD walk now (files `[prd-gap]` issues); `--status` reads the verdicts |
| `security-scan SLUG` | penthera scan of merged main; findings above the floor **file** `[security]` issues |
| `host-tools` | install/verify the host browser + scanner toolchain (once per VPS) |
| `base list` | shared base aliases → per-platform snapshots + live bake jobs |
| `base bake --platform P --name N [--seed V] [--seed-kind K] [--alias A] [--wait]` | **spends cloud time**: start a server-side dev-base bake; `--wait` polls |
| `base ensure --platform P [--alias A] [--name N] [--yes] [--wait]` | no-op when the alias (default `shared-base`) already maps P; otherwise explains and **only bakes with `--yes`** |
| `bake SLUG [--wait]` | **spends cloud time**: server-side per-repo golden-snapshot bake |

CLI quirks (v0.1.5):
- **`-f` does not follow.** Use `--follow`.
- **`--file` takes a value.** On `discoveries`, write `--file yes`.
- **Warnings and graph problems aren't printed.** `config --json` hides
  roster warnings, and `backlog` hides `graph_problems`.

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
