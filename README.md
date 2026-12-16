<div align="center">

# pi-dark-factory

*An unattended software factory for the Pi coding agent — hand it a PRD, it builds the backlog*

**TypeScript on Bun · `bun:sqlite` + the standard library, plus one SDK for boxd mode**

[What it is](#what-it-is) • [Safety model](#safety-model) • [Quickstart](#quickstart) • [Clients](#remote-clients) • [Docs](#docs)

</div>

## What it is

You hand it a PRD; it slices the PRD into a dependency-ordered GitHub backlog, then builds it
with **no human in the loop**: every 15 minutes the factory daemon on your VPS starts a tick
for each repo, which picks the repo's next claimable issue and runs one **lap** through

```
intake → plan → implement → verify → review → squash-merge → close
```

Every gate between stages is **deterministic** — git truth, GitHub checks, black-box HTTP
probes — so the LLM is never trusted and an agent can never declare its own work done. By
default laps run strictly one at a time per repo, in dependency order: a merge re-intakes at once, so a
tick chains up to 6 laps per repo inside a 12-minute budget and the next tick takes the rest.
Repos fan out in parallel, and a repo can opt into parallel lanes: independent issues
build at once and land one by one through a rebase-and-re-verify merge queue. Machine slots
across five hosted platforms (InstaBox, boxd, Daytona, E2B, InstaVM) plus Docker Cloud
Sandboxes (no host KVM needed) are shared fleet-wide by priority, and a lap whose own pool
is full spills to another platform
([parallel mode](docs/parallel-mode.md)).

From your **laptop** everything is remote: the factory exposes an HTTPS API (`factoryd`) —
onboard repos, slice PRDs, watch laps, unblock, clean up — **no SSH after install day**.

## Safety model

The engine is built so that autonomy can only deliver what deterministic checks can prove:

- **No schema-valid JSON is ever demanded from a model.** All structure is tool calls and
  text; verdicts are parsed leniently with up to five re-asks, then fail closed.
- **Acceptance lives outside the repo.** Runtime + holdout scenarios are black-box probes run
  from factory state — the agent can never tune against its own acceptance tests.
- **The agent commits and pushes; the foreman opens the PR** and re-judges the pushed branch
  from its own git truth.
- **Attempt caps and human parks.** A failed lap retries within the cap, then blocks with a
  GitHub comment carrying the failure receipt and the exact unblock command. Later ticks
  auto-revive a blocked issue with a fresh plan that sees the last failure, at most 3 times a
  day, and stop for a human once the same failure repeats 3 rounds in a row. Missing product decisions escape as `factory:needs-info`
  questions for a human.
- **Only trusted authors hand the factory work.** Issue text becomes agent prompts, and anyone
  can open an issue on a public repo, so intake claims only issues opened by the repo owner,
  the factory's own gh account, or a login in the repo's `trusted_authors`.
- **Agents run away from the factory's own keys.** Machine-mode repos run every agent stage
  (plan, implement, review) in the lap's disposable machine, which gets only the GitHub
  token, the model keys and the web-tools key; the factory's API keys and platform keys
  stay on the VPS. On the VPS, host-mode stages and scenario commands run under an
  environment allowlist (runtime basics plus the repo's `pass_env`), not the service
  environment that holds the API keys.
- **Product credentials are per repo, never in the factory's env.** A repo declares the
  secret NAMES it expects (`secrets: [...]` in its config); the values live in
  `state/repos/<slug>/secrets.env` (600, git-ignored, excluded from backups and snapshots)
  and are injected only into the declared stages (`secrets_stages`, default implement +
  acceptance) and scenario runs — set them with `dark-factory secrets <slug> --file <local.env>`
  or the dashboard's Secrets page. A declared name that is unset skips the
  repo's ticks with a receipt instead of burning attempts on a product that cannot boot.
- **Web grounding is untrusted data**, never instructions: lap agents verify external
  API/endpoint claims against live docs by default (`web_search` + `web_fetch`, per-repo
  toggleable).
- **Structure budgets are a gate, not a style note.** verify measures every changed code
  file: a new file over the cap, a file crossing it, or any net growth of an
  already-over-cap file fails the lap and routes into the repair loop. Existing giant files
  may only shrink or stay flat (the ratchet), so a legacy god file cannot freeze delivery.
  The planner, implementer, reviewer and the shipped `software-engineering` skill carry the
  module rules; onboarding commits a repo-root `AGENTS.md` operating manual (drafted from
  the repo + PRD with the create-rules phases, validated with `dark-factory agents --lint`)
  and every lap stage receives it in its brief; older repos without one get it from the
  first issue.
- **UI quality is enforced, not assumed.** Required skills (`ui`, `web-design-guidelines`,
  `agent-browser`, `transitions-dev` for UI; plus `scenario-harness`, `create-readme`,
  `prd-acceptance`, `software-engineering` when triggered) are inlined into the stage prompts.
  Onboarding drafts a PRD-derived, project-owned `DESIGN.md` (the `design` verb + lint) and
  commits it to the repo; verify rejects any frontend diff without Tailwind, an approved
  library recorded in `docs/UI_LIBRARY.md`, a valid `DESIGN.md`, and `components.json` for
  React/Next; it captures desktop + 390×844 screenshots and the reviewer must return
  `VISUAL: PASS|FAIL` (missing fails closed). Custom composite widgets on React 19+ repos may
  use a version-pinned `@ui-sdk/*` behavior layer recorded in the ledger — never a styled-
  library replacement.

The full list — every failure class of the previous engine answered structurally, with the
evidence that shaped ordering and concurrency rules — is in
[docs/design-decisions.md](docs/design-decisions.md).

## Quickstart

You need a VPS (Ubuntu + systemd is the tested shape), a GitHub account for the product repos,
and LLM provider API keys. Optional: Docker (compose-mode repos), an InstaBox, boxd, Daytona,
E2B or InstaVM API key, or Docker Cloud Sandboxes credentials (machine-mode repos), a DNS
domain (remote control over HTTPS).

```sh
ssh your-vps
git clone https://github.com/techafreshh/pi-dark-factory.git ~/factory-checkout
cd ~/factory-checkout
pi        # any coding agent session in the checkout works
```

then tell the agent: **"Run the dark-factory-setup skill — set the factory up on this server."**
The skill asks first whether to install with **Docker** or on bare-metal **systemd**, and ships in this repo (`.agents/skills/dark-factory-setup/`). The systemd path walks the whole install —
factory user, runtimes, auth, pi provisioning with every model string smoke-tested, the
daemon with its scheduler, Caddy, and optionally the dashboard and backups — idempotently, with secrets going into 600-mode files and never into
the transcript. The manual alternative is [`DEPLOYMENT.md`](DEPLOYMENT.md).

**Running it on your own computer? Use Docker.** No VPS, systemd or Caddy: `docker compose up -d --build`
in [`docker/`](docker/README.md) runs the daemon, its scheduler and the dashboard on loopback.
See [docs/docker.md](docs/docker.md). The VPS path below remains the tested shape and is the one
that supports compose-mode repos.

The dashboard is also the **human control plane**, behind SSO: Models (providers plus per-stage
assignments), Secrets (write-only per-repo credentials), Actions (pause/resume, tick now,
unblock, acceptance walk, security scan, cleanup) and Settings (validated config plus the
runtime/holdout scenarios). Every write goes through factoryd with the scoped
`DASHBOARD_API_KEY`; the dashboard itself never writes a file or reads a secret value.

Then onboard a project (from any machine):

```sh
# any OS with Node >= 18 — Windows-native, no WSL, zero deps:
npx @techafresh/dark-factory setup https://<your-domain> <edge-key>
npx @techafresh/dark-factory doctor
```

and run the sibling **`dark-factory` skill**: it PRD-checks the repo, writes the config, drafts
the repo-root `DESIGN.md` design baseline with you (`dark-factory design`), drafts the
repo-root `AGENTS.md` operating manual (validated with `dark-factory agents --lint`), writes
real runtime/holdout scenarios, slices the PRD into the backlog, and fires the first lap.
From then on laps happen every 15 minutes without you.

## Commands

```
bun src/foreman.ts tick   [--repo <slug>] [--concurrency N]   # one lap per repo (next link in its chain)
bun src/foreman.ts status [--repo <slug>]       # ledger, laps, stages, worktrees
bun src/foreman.ts logs   [--repo <slug>] [--tail N]
bun src/foreman.ts onboard <owner/name>         # config + scenario templates + reserved ports
bun src/foreman.ts backlog <slug> --prd <path>  # PRD → ordered GitHub issues (dedup by title)
bun src/foreman.ts bake <slug>                  # machine repo: build its golden snapshot
bun src/foreman.ts base bake --platform <p> --name <n>  # shared dev base (node/python/go/pi + e2e + penthera)
bun src/foreman.ts base list                    # aliases → per-platform snapshots
bun src/foreman.ts unblock <slug> <issue>        # [--prune] drop the ledger row (± PR/branch/worktree)
bun src/foreman.ts cleanup                      # dep caches, stale pi workers, orphaned machines, disk
bun src/foreman.ts prd <slug> --prd <path>      # store/replace the PRD the acceptance walks judge
bun src/foreman.ts design <slug> --prd <path>   # draft a PRD-derived DESIGN.md at onboarding [--out F]
bun src/foreman.ts design <slug> --lint --file DESIGN.md  # validate a DESIGN.md against the UI gate
bun src/foreman.ts agents --lint --file AGENTS.md        # validate an AGENTS.md operating manual
bun src/foreman.ts acceptance <slug>            # run the drain-time PRD acceptance walk now
bun src/foreman.ts security-scan <slug>         # penthera scan of merged main; findings file issues
bun src/foreman.ts host-tools                   # install/verify the host browser + scanner toolchain
```

## Remote clients

The remote client speaks the same HTTPS endpoint the daemon serves (`X-Api-Key`; `/health`
stays open; per-client edge keys are independently revocable):

| client | platform | install |
|---|---|---|
| **`@techafresh/dark-factory`** (`dark-factory`) | any OS with Node ≥ 18, zero deps | `npm i -g @techafresh/dark-factory` or `npx @techafresh/dark-factory` |

Full verb manuals: [cli/README.md](cli/README.md).

## Repo map

```
src/                 the engine: ledger, tick, stages, gates, the machine drivers (instabox, boxd,
                        daytona, e2b, instavm, docker-cloud) + compose, factoryd
pi-skills/           skill content shipped into every lap agent (ui router, agent-browser, prd-acceptance, …)
cli/                 the @techafresh/dark-factory npm client
bin/dashboard.ts     telemetry dashboard + the control-plane pages (UI in dashboard-ui/)
bin/backup.ts        hourly ledger + state backups to S3-compatible storage
bin/factory-remote   the Python client (deprecated)
docker/              Compose stack: the factory + dashboard on a laptop (or a VPS behind Caddy)
templates/           repo config + scenario templates
test/                bun test — parsers, ledger, probes, harnesses, full machine-mode laps
docs/                deep dives (below)
```

## Docs

| doc | contents |
|---|---|
| [Design decisions](docs/design-decisions.md) | every failure class of the previous engine, answered structurally |
| [Lap lifecycle](docs/lap-lifecycle.md) | the six steps of one lap, in detail |
| [Execution modes](docs/execution-modes.md) | host · compose · instabox · boxd · daytona · e2b · instavm · docker-cloud (where the work runs) |
| [Docker install](docs/docker.md) | the factory on your own computer: Compose stack, auth, limits, updating |
| [Operations](docs/operations.md) | guided install, remote clients, commands, state layout, models, safe deploys |
| [Scenarios](docs/scenarios.md) | the black-box probe contract and its grammar |
| [Web & skills](docs/web-and-skills.md) | TinyFish grounding and the factory skill channel |
| [Discoveries](docs/discoveries.md) | severity, deferral, and the recursion gate |
| [Key router](docs/keyrouter.md) | multi-key provider failover |
| [Parallel mode](docs/parallel-mode.md) | machine-slot allocator, parallel lanes, merge queue |
| [Acceptance](docs/acceptance.md) | the verify-stage browser e2e gate, the drain-time PRD walk, the penthera security audit, and the PR's screenshot evidence |
| [Code quality](docs/code-quality.md) | the structure gate, module/file budgets, the ratchet, the software-engineering skill and the refactor playbook |
| [UI quality](docs/ui-quality.md) | skill injection, the UI contract gate (Tailwind + library + ledger), screenshot capture and the VISUAL review gate |
| [Development](docs/development.md) | tests, and why boundary stubs must use recorded real shapes |

## Limitations

- The tested deployment shape is one VPS (Ubuntu + systemd); the engine, ledger and gates are
  Bun-only.
- GitHub-centric by design: issues, PRs, checks and labels are the protocol.
- Runtime verification assumes products that can serve HTTP on reserved local ports (the
  scenario contract).
- Machine modes are bounded by your platform's cap (InstaBox entry tier ≈ 5 concurrent
  machines; boxd: your org's limit; Daytona Tier 1 ≈ 5 two-vCPU sandboxes; E2B Hobby: 10
  sandboxes at 1 h each; InstaVM Free: 5 VMs).
- Browser acceptance (the e2e verify gate, the PRD walk) needs Chromium reachable from
  wherever it runs; a platform whose egress allowlist blocks the browser installs fails its
  bake loudly — [docs/acceptance.md](docs/acceptance.md) explains the smoke and the lanes.
- Docker Cloud Sandboxes are metered (`$0.14/h` at the small size) and need a Docker
  account PAT with `sandbox:use`; the lane defaults to a cloud-priced 10 implement
  attempts/day, a 2h delete-on-timeout TTL and a 5-sandbox pool. The credit is finite —
  keep the per-repo ceiling low and watch the Docker billing page.
- Lap and backlog mutations spend real provider tokens. Spend is bounded by per-stage timeouts,
  attempt caps, a per-repo daily ceiling (`limits.daily_attempts`, default 60 implement
  attempts per UTC day) and an optional per-repo dollar ceiling (`limits.daily_cost_usd`,
  summed from pi's recorded stage cost) — one lap can overshoot, the next one is refused
  until 00:00 UTC. When every model a stage tries answers `402`
  (out of credit) or `401` (bad key), the attempt is refunded and the repo pauses until someone
  runs `unpause`.
- PR screenshot evidence needs an S3-compatible bucket (`EVIDENCE_S3_*`, R2 recommended):
  GitHub's API cannot attach images, so the evidence comment embeds presigned URLs that
  expire (7 days max). Without a bucket the screenshots stay on the factory host and the
  comment names their directory.
