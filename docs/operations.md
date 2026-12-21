# Operations — setup, clients, commands, state, models, deploys

Everything an operator touches day to day: the guided install, the remote clients, the command surface, on-disk state, model wiring and safe deploys.

## Setting up a factory — the guided way

### What you need

- A **VPS** (Ubuntu + systemd is the tested shape) you can SSH into.
- A **GitHub account** — it hosts the product repos, issues and PRs the factory works on.
- One or more **LLM provider API keys** (the stages' fuel; per-stage models and fallbacks
  are configured per repo).
- Optional: **Docker** on the VPS for compose-mode repos; an API key for a machine platform
  (**InstaBox**, **boxd**, **Daytona**, **E2B** or **InstaVM**), or **Docker Cloud
  Sandboxes** credentials (`DOCKER_ID` + `DOCKER_PAT` with `sandbox:use`, no host KVM), for
  machine-mode repos; a **DNS domain** if you want remote control over HTTPS.

### The guided install (on the server)

```sh
ssh your-vps
git clone https://github.com/you/pi-dark-factory.git ~/factory-checkout && cd ~/factory-checkout
pi        # any coding agent session in the checkout works
```

then tell the agent: **"Run the dark-factory-setup skill — set the factory up on this
server."** The skill ships in this repo (`.agents/skills/dark-factory-setup/`) and turns the
install into an agent walk-through instead of a script:

- one **decision batch up front** (factory user name; GitHub auth style; the model lineup
  per stage with thinking levels and fallback chains; pi packages/extensions; remote
  control + domain; optional ClinePass key router; container mode; a machine lane
  (InstaBox, boxd, Daytona, E2B, InstaVM or Docker Cloud Sandboxes); a first smoke lap),
  then no more surprises;
- `DEPLOYMENT.md` executed **phase by phase with a verify after each** — factory user,
  runtimes, `gh` + provider auth, full `~/.pi` provisioning (custom `models.json`
  providers, packages, every `provider/model:thinking` string smoke-tested against the
  live API), factory code + state dir, factoryd with its scheduler + Caddy, optional
  dashboard and backups;
- **idempotent**: a re-run resumes, never re-does; secrets go into 600-mode files and
  never into the transcript.

**Done means**: `pi-factoryd` green with its scheduler on (`/health` shows
`scheduler_minutes: 15`) behind Caddy with its API key in `factoryd.env` (600), every model string proven by a live
smoke call, the laptop able to `doctor` in over HTTPS — and, if you opted in, Docker or
the machine-platform keys wired into the service environment.

### Day 2 — onboarding a project (back on your laptop)

The remote client speaks to the factory's HTTPS endpoint (`X-Api-Key` edge gate —
the daemon additionally rejects keys it does not hold; Caddy OR-matches the
revocable per-client edge keys; `/health` stays open):

```sh
npx @techafresh/dark-factory setup https://<your-domain> <edge-key>
npx @techafresh/dark-factory doctor
```

(The deprecated Python client `bin/factory-remote` still speaks the same API
as an offline fallback, but the CLI above is the documented surface.)

Machine images are remote too: `dark-factory base list`, `dark-factory base ensure
--platform <p> --yes --wait`, `dark-factory base bake --platform <p> --name <versioned>
--wait`, and `dark-factory bake SLUG --wait`. They start a detached server-side job and
poll its status, so an E2B/Daytona build never holds the laptop's connection open.

Then run the sibling **`dark-factory` skill** and say "onboard <owner/name>": it PRD-checks
the repo, writes the repo config (mode included), drafts the repo-root `DESIGN.md` design
baseline from the PRD with you (`dark-factory design`, validated with `--lint`, committed
before the first lap), drafts the repo-root `AGENTS.md` operating manual from the repo + PRD
(validated with `dark-factory agents SLUG --lint --file AGENTS.md`, committed before the
first lap, then injected into every plan/implement/review/acceptance brief) and real
runtime/holdout scenarios, slices the PRD into the
dependency-ordered backlog, and fires the first lap. From
then on laps happen every 15 minutes without you; you read receipts in `laps.log` or on
GitHub, and the only manual moment is answering a `factory:needs-info` question.
Machine repos use the shared dev base (`foreman base bake`) or bake their own golden
snapshot once (`foreman bake <slug>`) — onboarding reminds you when.

The manual alternative for all of the above is [`DEPLOYMENT.md`](../DEPLOYMENT.md) — the
runbook the setup skill executes.

## Commands

```
bun src/foreman.ts tick   [--repo <slug>] [--concurrency N]   # one lap per repo (next link in its chain)
bun src/foreman.ts status [--repo <slug>]       # ledger, laps, stages, worktrees
bun src/foreman.ts logs   [--repo <slug>] [--tail N]
bun src/foreman.ts onboard <owner/name>         # config + scenario templates + reserved ports
bun src/foreman.ts backlog <slug> --prd <path>  # PRD → ordered GitHub issues (dedup by title)
                                                 #   [--max N] [--dry-run]
bun src/foreman.ts bake <slug>                  # machine repo: build its golden snapshot
bun src/foreman.ts base bake --platform <p> --name <n>  # bake a shared DEV base (instabox |
                                                 # boxd | daytona | e2b | docker-cloud):
                                                 # node/python/go/pi + Docker Engine/Compose +
                                                 # e2e Chromium + penthera, recorded per platform
bun src/foreman.ts base list                    # aliases and their per-platform snapshots
bun src/foreman.ts unblock <slug> <issue>        # [--prune] drop the ledger row (± PR/branch/worktree)
bun src/foreman.ts cleanup                      # dep caches, stale pi workers, orphaned machines, disk
bun src/foreman.ts prd <slug> --prd <path>      # store/replace the PRD the acceptance walks judge
bun src/foreman.ts design <slug> --prd <path>   # onboarding: draft a PRD-derived DESIGN.md [--notes T] [--out F]
bun src/foreman.ts design <slug> --lint --file DESIGN.md  # validate a DESIGN.md against the UI gate
bun src/foreman.ts agents --lint --file AGENTS.md        # validate an AGENTS.md operating manual
bun src/foreman.ts acceptance <slug>            # run the drain-time PRD walk now (docs/acceptance.md)
bun src/foreman.ts security-scan <slug>         # penthera scan of merged main; findings file issues
bun src/foreman.ts host-tools                   # install/verify the host browser + scanner toolchain
```

`--state-dir <path>` overrides the state root (default `$PI_FACTORY_STATE` or `./state`).

## State layout (outside the repo, survives code updates)

```
<state>/
  factory.db                # claim ledger + laps + stage runs (token usage per stage)
  laps.log                  # receipts — the audit spine
  repos/<slug>/config.json  # per-repo config (see templates/repo.config.json)
  repos/<slug>/runtime.json  # black-box acceptance (OUTSIDE the product repo)
  repos/<slug>/holdout.json  # adversarial acceptance, second port
  repos/<slug>/revives.json  # auto-revive bookkeeping (daily count, failure signatures, inputs epoch)
  repos/<slug>/paused        # present = ticks skip the repo; "<iso> <reason>" for a billing hold
  repos/<slug>/screens.json  # success-tour routes (+ optional auth setup) for the PR evidence (docs/acceptance.md)
  repos/<slug>/evidence/     # suite screenshots + tour captures, pruned (10 runs / 30 days)
  repos/<slug>/secrets.env   # per-repo PRODUCT secrets (600; names in config.json).
                             #   git-ignored, excluded from backups/snapshots — re-add after a restore
  repos/<slug>/source/       # main checkout (fetch + hard reset each tick; agent never works here)
  repos/<slug>/issues/<n>/   # plan.md, findings.md, stage JSONLs, Pi sessions, discoveries
  base-snapshot.json         # base aliases → per-platform snapshots
                             # (shared-base.platforms.<p>; foreman base bake)
  base-bakes/<p>.json        # last server-side base bake job (CLI poll status)
  bakes.err                  # stderr of a bake child that died before receipts
  repos/<slug>/bake.json     # last server-side per-repo bake job
  backup.json                # last backup result (bin/backup.ts)
  worktrees/<slug>/issue-<n>/ # the only place agents ever work (host + compose modes)
```

Machine-mode lap machines (instabox, boxd, daytona, e2b, instavm, docker-cloud) are remote: the only local trace of one is its stage
JSONLs in `issues/<n>/` — clones, sessions and the machine itself live and die on the
platform's side. Docker Cloud Sandboxes are the only machine lane that needs no host KVM
(and therefore works in the Compose install); its credential is `DOCKER_ID` + `DOCKER_PAT`
with the `sandbox:use` permission. Cloud sandboxes are **account-scoped**, not state-dir
scoped: a factory's janitor only recognizes its own ledger. Run one Docker account per
factory state dir (or isolate test state dirs on their own account), otherwise another
factory's janitor can reap the `pdf-*` lap sandboxes it cannot account for.

A shared dev base (`foreman base bake`) is recorded under
`base-snapshot.json` → `shared-base.platforms.<platform>`; repos say
`"snapshot": "shared-base"` and each platform resolves its own physical snapshot. The
contents (node/python/go/pi, Docker Engine + Compose, e2e Chromium, penthera) are summarized
in the entry and shown by `foreman base list` / `dark-factory doctor`. The base installs
`/usr/local/bin/pdf-docker-up`, an idempotent daemon starter for laps on platforms whose init
does not launch `dockerd` itself.

### PR screenshot evidence

Every e2e run stores its screenshots under `state/repos/<slug>/evidence/<run>/`
(`artifacts/` from failed tests, `tour/` from the success tour). With an
S3-compatible bucket configured (`EVIDENCE_S3_*`; Cloudflare R2 recommended —
10 GB free, zero egress), the factory uploads the PNGs and embeds presigned GET
URLs in the PR evidence comment. GitHub's API cannot attach image files, so a
signed URL is the supported inline path; the bucket stays private and the links
expire after `EVIDENCE_URL_TTL_SECONDS` (default and maximum 604800). MinIO and
Backblaze B2 use the same API; `PDF_EVIDENCE_USE_S3_FALLBACK=1` reuses the
backup `S3_*` bucket. Without a bucket the comment names the on-host directory.
Retention: `PDF_EVIDENCE_KEEP` (10 runs) and `PDF_EVIDENCE_DAYS` (30); add a
bucket lifecycle rule on the `evidence/` prefix so uploads expire too.
See [acceptance.md](acceptance.md) for the tour and its route list.

### Per-repo product secrets

A repo whose product needs its own third-party credentials (Stripe, a private registry)
keeps them OUT of `factoryd.env`: the config declares the NAMES only —

```jsonc
"secrets": ["STRIPE_KEY", "RESEND_KEY"]
```

— and the values live in `state/repos/<slug>/secrets.env` (600). Set them remotely with
`dark-factory secrets <slug> --file <local.env>` (the local file is read client-side; values
never ride a prompt, a URL or a read path), or in the dashboard's **Secrets** page: it
sets/replaces individual declared names (blank = keep), removes names, or replaces the whole
file, and never returns a value. The page is the safer path when your interface is an agent —
a key typed into the dashboard never enters a chat transcript. On a shell install the file is
also the local interface: edit it directly. **Config is the contract:** only names declared
in `secrets` are injected — a line in the file that was never declared is status-visible
(and removable in the dashboard) but never reaches a stage. Agent stages are scoped by
`secrets_stages` (default `["implement", "acceptance"]`; plan and review are read-only and
get none unless the repo opts in). Scenario commands and acceptance runs always get the
declared values because they run the product. Everything rides host, compose and every
machine lane; nothing else does. `dark-factory secrets <slug>` shows declared/set/missing;
a declared name that is unset makes ticks skip the repo with a receipt instead of spending
attempts. The file is excluded from backups and snapshots by design: after a state restore,
re-upload the secrets.

Agent stages run WITH these values in their environment, so a stage that prints its env, a
failing command that echoes a token, or a commit message can put one into the pi session
JSONLs and receipts. The read surfaces (status, doctor, the secrets routes, the dashboard's
secrets badge) carry names only, but they are not a transcript scrubber — use scoped,
revocable credentials for anything the product does not strictly need, and rotate on
suspicion. Two deterministic checks back that up: the verify stage **fails the lap** if the
branch diff contains a declared value (the PR must not carry a credential), and the lap end
**receipts `secret-leak-suspected` with the names** when a session transcript printed one
(rotate it; the value may already be in the model provider's logs). `PATH`, `HOME`, `USER`, `SHELL`, `PWD`, `ENV`, `BASH_ENV`, `NODE_OPTIONS`,
`NODE_PATH`, `PYTHONPATH`, `PYTHONSTARTUP`, `RUBYOPT`, `PERL5OPT` and the
`PDF_`/`PI_`/`GIT_CONFIG_`/`LD_` prefixes are reserved: a secret cannot shadow the stage's
runtime plumbing (`GIT_LFS_TOKEN`, for example, is allowed — only `GIT_CONFIG_` is the
factory's).

## Models

```jsonc
"models": {
  "default":   { "provider": "zai", "model": "glm-5.3", "thinking": "medium", "fallback": [] },
  "implement": { "provider": "deepseek", "model": "deepseek-v4.1-flash", "fallback": ["zai/glm-5.3:high"] },
  "review":    {}
}
```

`default` applies to every stage until overridden; stage entries inherit unspecified fields.
Fallback strings are `provider/model[:thinking]`. Provider errors advance the chain; timeouts
and spawn errors stop it. Tier lesson from the old factory's logs: cheap model for plan fan-out,
disciplined model for implement/review.

The roster itself is administered through the daemon (the dashboard's Models page is a client):

- `GET /models` — the live provider roster, keys stripped.
- `POST /models/detect` — `{slug, providerId?, baseUrl?, api?, apiKey?}` fills a pasted model
  slug's metadata for the dashboard form (`api` is an endpoint path such as `/chat/completions`,
  `/responses` or `/messages`; legacy Pi dialect tokens are still accepted). Sources, in precedence order: the live roster's
  entry for `providerId`; the provider's own `/models` endpoint (OpenRouter and friends
  expose `context_length` / `max_completion_tokens`); **models.dev** (the public open-source
  catalog: `limit.context`, `limit.output`, `reasoning`, `reasoning_options[].values`,
  modalities, cost); then `pi --list-models <slug>`. The response carries `contextWindow`,
  `maxTokens`, `reasoning`, `input`, `cost`, an exact `thinkingLevelMap` derived from the
  effort values (models.dev's `none` is pi's `off`), `sources` and human-readable `notes`.
  Detection is read-only and never returns a key. A stored key is probed only against the
  provider's existing `baseUrl`; a changed base URL requires re-entering the key, and
  `$ENV` / `!command` references are never resolved or executed. A scoped dashboard key
  probing a new host with a literal key must still match `PDF_MODEL_HOSTS` when it is set
  (same rule as creating a provider); the operator key is unrestricted. `PDF_MODELS_CATALOG_URL`
  overrides the catalog URL for an offline mirror or tests; the catalog is cached six hours
  per daemon process.
- `POST /models/providers` — body
  `{id, name?, baseUrl, api, apiKey? | apiKeyEnv?, models: [id | {id, contextWindow?, maxTokens?, reasoning?, thinkingLevelMap?, cost?, input?}], smoke?}`.
  `api` is the endpoint path appended to `baseUrl` — `/chat/completions` (default), `/responses`
  or `/messages` — shown and accepted as a path; the server translates it to Pi's dialect token
  when writing `models.json`. A bare model-id string is enough for the basic form; metadata fields
  are optional and auto-filled by detection when present. Legacy Pi tokens such as
  `openai-completions` are still accepted on input. The scoped dashboard key may create a **new**
  provider only with a literal inline `apiKey` and an id that is neither reported by pi's live
  `--list-models` roster nor present in `auth.json` (pi resolves those credentials before
  models.json, so a colliding id could send one to the new host). Chat-completions models default
  Pi's `compat.supportsDeveloperRole` to `false` (so Pi sends the standard `system` role); explicit
  per-model `compat` flags are stored and round-trip through the dashboard. Env references and
  keyless/OAuth providers need the operator key; the dashboard may always edit an existing
  provider, add model rows and smoke them. `PDF_MODEL_HOSTS` in `factoryd.env` is an optional
  comma-separated host allowlist for dashboard-created providers (a leading `.` matches a
  subdomain suffix); unset means any HTTPS host (a documented accepted risk — see
  `docs/design-decisions.md`). The operator key is not constrained by it.
  The provider is validated, **every model is smoked** through a candidate roster (one tiny
  `pi --no-tools` call) and only then is `models.json` backed up and swapped atomically (600).
  `{smoke:false}` is an explicit, receipted opt-out. `apiKeyEnv` stores `"$NAME"`, never the
  value; an omitted `apiKey` keeps the existing one **only when `baseUrl` is unchanged** —
  changing the host requires re-entering the key, so a stored credential is never sent to a
  new endpoint. Allowed env names are the provider-key defaults
  (`ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `ZAI_API_KEY`, `DEEPSEEK_API_KEY`) plus an
  explicit `PDF_MODEL_KEY_ENVS` list in `factoryd.env`; factory-delivered/plumbing names are
  refused. A scoped dashboard key may reference an env key only on a host an existing provider
  already binds that key to — creating the first key→host binding requires the operator key.
- `DELETE /models/providers/<id>` — refused while any repo config still routes to the provider,
  and when it is the last provider.
- `POST /models/smoke` — `{provider, model, thinking?}` tests one live roster entry and returns
  latency/usage or the error.
- `POST /repos/<slug>/models` — the Models page's **Assignments** form: a models-only config
  patch (`{models: {default, plan, implement, review, acceptance}}`) that still runs the full
  roster/thinking validation. `GET /repos/<slug>/config` gives the current assignment.

Add a provider from the dashboard (**Models → Add provider**) when it uses a literal inline key.
For env references or OAuth/built-in ids, use the operator route from the factory host
(`smoke:true` is the default; a failed smoke writes nothing):

```bash
KEY=$(sudo grep '^FACTORY_API_KEY=' /home/factory/factoryd.env | cut -d= -f2-)
curl -sS -X POST http://127.0.0.1:8077/models/providers \
  -H "x-api-key: $KEY" -H 'content-type: application/json' \
  -d '{"id":"my-provider","baseUrl":"https://api.example.com/v1","api":"/chat/completions",
       "apiKeyEnv":"MY_PROVIDER_KEY",
       "models":[{"id":"model-id","contextWindow":131072,"maxTokens":65536}],"smoke":true}'
```

For an env-referenced key, set `MY_PROVIDER_KEY` in `factoryd.env`, add it to
`PDF_MODEL_KEY_ENVS` unless it is one of the four defaults above, and add it to each
machine-lane repo's `env.pass_env`.

Provider reads report `keySet` / `keySource` (`inline|env|missing`) / `keyEnv` only — a key value
is never returned by any route or receipt. `baseUrl` must be HTTPS; plain HTTP is accepted only
for loopback, private LAN hosts and the key router's `host.docker.internal`, and in that case the
key crosses that LAN in clear text. A scoped dashboard key may write only a **literal** inline
`apiKey`; pi's `!command` and `$VAR`/`${VAR}` value resolution and changes to an existing
provider's `baseUrl` are operator-only (a stored `auth.json` credential could follow it). The
operator key keeps the re-key-on-baseUrl-change rule.

## Deploying changes to the factory

```sh
cd /home/factory/pi-dark-factory && sudo -u factory git pull --ff-only
sudo -u factory env PATH=/home/factory/.bun/bin:/usr/bin:/bin bun install --frozen-lockfile   # only when package.json changed
sudo systemctl restart pi-factoryd
```

Two code surfaces load differently:

- **Repo ticks** are `foreman tick --repo <slug>` processes the scheduler (or `dark-factory
  tick`) starts, so each one loads the code on disk when it starts. A pull reaches the next
  tick without a restart, and a lap already running keeps the code it started with.
- **The daemon** (pi-factoryd, :8077) keeps its start-time code for the API routes and the
  scheduler loop until it restarts. Restart it after any change to `factoryd.ts`, `ops.ts`,
  `scheduler.ts` or code they import. With `KillMode=process` (below) the restart leaves
  running ticks alone, so it is safe at any time.

### Daemon scheduler

The daemon schedules ticks: on the quarter hour it starts one tick process per idle repo,
spaced `PDF_SCHEDULER_GAP_MS` apart (default 1 s), then runs the machine janitor once. A
repo whose previous tick still runs is skipped, so a long lap delays only its own repo.
`PI_FACTORY_CONCURRENCY` caps how many repo ticks run at once. The scheduler is off unless
`PDF_SCHEDULER_MINUTES` is set. `PDF_TICK_ON_START=1` adds one pass about 10 s after the
daemon starts, for a laptop that slept through quarter hours; it is off by default so a
daemon restart on the VPS (a `git pull`) does not start extra laps, and the
[Docker stack](docker.md) turns it on. This deployment sets the scheduler in a drop-in:

```sh
sudo mkdir -p /etc/systemd/system/pi-factoryd.service.d
sudo tee /etc/systemd/system/pi-factoryd.service.d/scheduler.conf >/dev/null <<'EOF'
[Service]
Environment=PDF_SCHEDULER_MINUTES=15
# a restart stops only the daemon; the tick processes it started run their
# laps to the end (each holds its repo's pidfile, so nothing double-runs)
KillMode=process
EOF
sudo systemctl daemon-reload
sudo systemctl disable --now pi-factory.timer   # one scheduler, not two
sudo systemctl restart pi-factoryd              # switching over: do this one restart with laps idle
curl -s localhost:8077/health | grep scheduler_minutes   # 15
```

#### Machine slots

With the scheduler on, the daemon also runs the slot allocator's heartbeat every 15 s
(sweep dead lease holders, grant waiting requests; laps also decide on their own polls,
so a daemon restart never stalls one). `/health` reports `pools`: cap, granted, waiting
and parked per platform. Settings go in `factoryd.env`; the daemon's tick children
inherit them:

| Variable | Default | Meaning |
|---|---|---|
| `PDF_POOL_INSTABOX` | 5 | concurrent factory machines on InstaBox |
| `PDF_POOL_BOXD` | 10 | concurrent factory machines on boxd (a cost cap; the account allows 100) |
| `PDF_POOL_DAYTONA` | 5 | concurrent factory sandboxes on Daytona (Tier 1 org pool ≈ five 2-vCPU) |
| `PDF_POOL_E2B` | 10 | concurrent factory sandboxes on E2B (Hobby plan cap) |
| `PDF_POOL_INSTAVM` | 5 | concurrent factory VMs on InstaVM (Free plan cap) |
| `PDF_POOL_DOCKER_CLOUD` | 5 | concurrent Docker Cloud Sandboxes (the account quota is 10; every sandbox is metered) |
| `PDF_DOCKER_CLOUD_NETWORK` | unset (inherit) | `allow-all` / `deny-all` inline policy for docker-cloud base bakes and laps; unset uses the cloud account policy |
| `PDF_AGING_MINUTES` | 30 | a waiting request moves up one priority level per this many minutes |
| `PDF_SLOT_WAIT_MS` | 840000 | how long a tick waits for a slot before it parks its request and exits |
| `PDF_FLEET_DAILY_ATTEMPTS` | 0 (off) | implement attempts across every repo per UTC day |
| `PDF_FLEET_DAILY_COST_USD` | 0 (off) | recorded model spend across every repo per UTC day; no new lap starts once reached |

Per-repo priority, spill-over and parallel lanes are `scheduling` config keys
([parallel-mode.md](parallel-mode.md)). Set the dashboard's own copies
(`DASHBOARD_POOL_INSTABOX`, `DASHBOARD_POOL_BOXD`, `DASHBOARD_POOL_DAYTONA`,
`DASHBOARD_POOL_E2B`, `DASHBOARD_POOL_INSTAVM`) only if the daemon is unreachable from it; otherwise
it reads the caps from `/health`.

The older alternative is `pi-factory.timer`, a oneshot fleet tick every 15 minutes. systemd
can't start it again while it runs, so one long lap delays every repo (33 of 311 ticks
overran their slot in the week to 2026-11-09). To go back to it: remove the drop-in,
`daemon-reload`, restart the daemon, and enable the timer.

### Telemetry dashboard

`bin/dashboard.ts` (unit `pi-factory-dashboard`, bound to `10.0.1.1:8787`, behind Caddy and
Authelia at `pi-factory.techa.pro/dashboard/`) is a read-only telemetry sidecar: it opens
`factory.db` readonly, reads `laps.log`, the paused markers and the per-issue session files, and
imports nothing from `src/`. Pages: overview (needs-you, live laps, outcome and cost charts,
model health, machines with slot usage), projects, a paged/filtered/sorted lap list, a lap view
with its stages and the agent sessions (prompts, thinking, tool calls and results), Scheduling
(slot pools, leases, the waiting queue in grant order with priority after aging, parallel
lanes, merge queues, spill-over), **Models** (the provider roster, add/edit/remove in a modal
form — the completions endpoint is one of Anthropic Messages, OpenAI Chat Completions or
OpenAI Responses, and pasting a model slug auto-detects its context/output limits, reasoning
flag and per-level thinking map, which stays editable level by level — plus a per-model smoke
test, editing existing providers, plus per-repo **Assignments**), and **Secrets** (per-repo product
credentials: set/replace individual declared names, remove names, or replace the whole file —
values are write-only). A project page also carries the human control actions (pause/resume,
tick now, unblock, acceptance walk, security scan; Cleanup lives with them), and a **Settings**
page edits the **safe settings subset** of the repo config (limits, secrets_stages, scheduling,
acceptance, quality, timeouts, attempts, skip_labels, discoveries, ui) and **lints** the stored
runtime/holdout scenarios; full config and scenario writes stay operator-only. Needs-you flags
a lane waiting over an hour for a slot. Routes are hash routes (`#/laps/123`) because
Caddy strips the `/dashboard` prefix.

The Models, Secrets and Settings pages and the project actions are the dashboard mutation
paths, and they never write a file: they proxy `POST/DELETE /api/models/*`, `/api/secrets`,
`POST /api/settings`, `POST /api/scenario/lint` and the action routes to factoryd, which
validates, smokes, receipts, and atomically writes `models.json`, `config.json` (safe keys) or
the repo's `secrets.env`. They use a **scoped** key: `DASHBOARD_API_KEY` in `dashboard.env`
(600) must match `DASHBOARD_API_KEY` in `factoryd.env`; the daemon accepts that key only for
`/models`, `/repos/<slug>/secrets`, `GET /repos/<slug>/config`, `POST /repos/<slug>/settings`,
`POST /repos/<slug>/models`, `GET /repos/<slug>/scenario`, `POST /repos/<slug>/scenario/lint`,
`/repos/<slug>/{tick,pause,unpause,unblock,acceptance/run,security/scan}` and `/cleanup`, so the
UI process never holds the fleet-config key or reads a secret value. Full config and scenario
writes stay operator-only: both can reach host code execution (`pi.binary`, `pass_env`, a
scenario start command). The CI gate (`merge.required_checks`) and new provider key→host
bindings are also operator-only; the dashboard may adjust the spend ceilings in `limits`, which
is an intentional control-plane knob. The config read redacts
`origin_url` (it may embed a private-clone token). If it is unset the control-plane pages answer 503. Same-origin writes are checked in
the dashboard (CSRF guard) before the daemon is called.

That key is still privileged in one dimension: a provider's `baseUrl` decides where every
stage's prompts go. Keep the dashboard behind SSO, and treat adding/editing a provider as an
operator action (the smoke call proves the endpoint answers, not that it is trustworthy).

The machine panel reads its API keys from the same `/home/factory/dashboard.env` (mode 600,
factory owned): `INSTABOX_API_KEY=`, `BOXD_API_KEY=`, `DAYTONA_API_KEY=`, `E2B_API_KEY=` or
`INSTAVM_API_KEY=`, never the whole `factoryd.env`. A missing key shows that provider as
"no key".

The UI is built into the committed `dashboard-ui/dist`: after a UI change run
`cd dashboard-ui && bun run build` and commit `dist`. A deploy is `git pull` and
`sudo systemctl restart pi-factory-dashboard`.

### State backups

`bin/backup.ts` copies the ledger (`VACUUM INTO`, integrity-checked) and the small state the
factory can't rebuild from GitHub (`laps.log`, each repo's `config.json`, `runtime.json`,
`holdout.json`, `revives.json`, `paused`) to the `pi-factory-backups` bucket on the VPS's MinIO
(the Langfuse stack's). Session files, clones, worktrees and key files are not included.
`pi-factory-backup.timer` runs it hourly at :07 as `factory`. Retention: every snapshot from
the last 48 hours, then the first of each UTC day for 30 days. Each run writes
`state/backup.json`; the dashboard's "Needs you" panel flags a failing backup or one older than
3 hours.

Credentials live in `/home/factory/backup.env` (mode 600): `S3_ENDPOINT`, `S3_BUCKET`,
`S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`. The MinIO user `pi-factory-backup` can only read and
write that bucket. `S3_ENDPOINT` is MinIO's address on the `web_gateway` bridge
(`http://10.0.1.21:9000`); if the container is recreated with a new IP, update it there
(`docker inspect langfuse-vps-setup-minio-1`).

```sh
sudo -u factory bash -c 'set -a; . /home/factory/backup.env; set +a; cd /home/factory/pi-dark-factory
  bun bin/backup.ts list                         # snapshot ids
  bun bin/backup.ts restore <id> /tmp/restore    # into an EMPTY dir, never over live state'
```

To put a restored ledger back: stop the daemon and wait for running ticks to finish, move
`state/factory.db*` aside, copy the restored `factory.db` in, start the daemon.

This MinIO runs on the same disk as the factory, so it covers a corrupted ledger, a bad
migration or a deleted file, not the loss of the VPS. Pointing `S3_ENDPOINT` at an off-site
bucket (any S3-compatible store) covers that too.
