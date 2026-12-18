---
name: dark-factory
description: >-
  Operate pi-dark-factory remotely through the dark-factory CLI (npm
  @techafresh/dark-factory) and GitHub: onboard a repo (PRD check, config,
  design baseline / DESIGN.md, agent rules / AGENTS.md, scenarios, backlog,
  first lap), read status,
  logs and live sessions, fire ticks, pause, unblock, clean up, and diagnose
  blocked or stuck issues. Use
  whenever the user mentions the factory or dark factory, adding a repo or PRD
  to it, slicing a backlog, firing a lap, why an issue is blocked, provider
  credit or billing holds, factory machines, or says things like "get X built
  by the factory" or "is the factory running".
---

# dark-factory (remote operator)

pi-dark-factory is an unattended loop on a VPS that turns GitHub issues into
merged PRs. You drive it with the `dark-factory` CLI over HTTPS and check its
work with a local `gh`. You never SSH to the server. Anything that exists only
server-side is handed to the operator as an exact command.

**This file is the router.** Read the reference for the task at hand:

| task | read |
|---|---|
| onboard a repo (PRD → config → DESIGN.md design baseline → AGENTS.md agent rules → scenarios → backlog → first lap) | [references/onboarding.md](references/onboarding.md) |
| operate: status, logs, sessions, pause, unblock, cleanup | [references/operations.md](references/operations.md) |
| an issue is blocked or a receipt looks wrong | [references/failure-signatures.md](references/failure-signatures.md) |
| exact verb flags, exit codes, CLI quirks | [references/cli.md](references/cli.md) |
| a repo needs its own product credentials (Stripe, a registry) | [references/cli.md](references/cli.md#per-repo-secrets) |
| a fix only the operator can make | [references/server-side.md](references/server-side.md) |

## Rules

- **Onboarding is an interview.** Walk every Stage 2 decision as its own
  question — models, mode, CI gate, attempts, spend ceiling, trusted authors,
  secrets, scheduling, discoveries, UI, web grounding and each `acceptance`
  capability (e2e, PRD walk, security). Never leave a capability at a default
  the user has not seen ([references/onboarding.md](references/onboarding.md)).
  Every repo with UI enabled gets a PRD-derived, committed `DESIGN.md` during
  onboarding (Stage 2b; the `design` verb drafts it) before backlog/first lap.
  Every repo — UI or not — gets a committed repo-root `AGENTS.md` operating
  manual during onboarding (Stage 2c, authored by you with the create-rules
  phases from the repo + PRD and validated with `dark-factory agents SLUG
  --lint --file AGENTS.md`); it rides into every lap stage prompt.
- **Get a yes before anything that spends tokens or writes:** `tick`, `backlog`
  (the preview runs the LLM slicer too), `backlog --create`, `design` (drafts
  `DESIGN.md` with the plan model), `onboard`, `config --json`, scenario writes,
  `secrets --file`, `discoveries --file`, `unblock --prune`. Show the exact
  payload or file first.
- **Repo-idle verbs.** `bake`, `acceptance`, `security-scan`, `prove-gates`
  and `scenario --test` take the repo lock; while a tick is live they answer
  HTTP 409 (a conflict, not a server fault). Check `status --repo SLUG`
  (`in_flight`) and retry when it is idle.
- **Confirm results on GitHub.** A `merged` row is real once `gh pr view`
  shows the PR merged and the issue closed.
- **Never echo a secret.** The API key lives in `~/.dark-factory/config.json`
  (600) or env; provider keys stay on the server. Print names, never values.
  Product secrets follow the same rule: the agent declares NAMES in the config,
  and the operator uploads values with `secrets SLUG --file <local.env>` — the
  agent never reads, prints, or composes a value (and the server's read path
  only ever returns names and set/missing).
- **Never edit the ledger or receipts.** They change only through verbs.
  Config goes through `config`; the one exception is a key outside the
  allowlist, which the operator edits server-side.
- **Scenarios are the verifier.** Never show their contents to the implementer
  and never move them into the product repo.
- **A slug names one repo.** Never touch another repo's rows.
- **Don't busy-poll.** A lap takes tens of minutes. Check once after a few
  minutes, report, and wait.
- **After a server-side fix, prove it once.** Watch one green run of the fixed
  path before re-driving laps.

## Connect

From any machine with Node ≥ 18:

```bash
npx @techafresh/dark-factory setup https://<factory-domain> <KEY>
dark-factory doctor
```

- **The key.** `FACTORY_API_KEY` or `DARK_FACTORY_LAPTOP_KEY` from
  `/home/factory/factoryd.env`. The operator reads it on the server once; it
  never goes into chat.
- **Precedence.** `--url/--key` flags beat the `DARK_FACTORY_URL` /
  `DARK_FACTORY_API_KEY` env vars, which beat the config file. `where` shows
  the active connection with the key masked (`where` and `session` ignore the
  flags).
- **Cleartext.** `setup` warns when an `http://` URL is not loopback — the key
  would travel in cleartext. Use `https://` except on a trusted local network.
- **`doctor` reports:** the daemon version; web-tools readiness; the laptop
  key; docker-cloud credential readiness; the scheduler mode; machine-slot
  usage; any open merge-queue turns; which per-platform snapshot each base
  alias (`shared-base`, …) maps to, and its contents; onboarded repos.
  `health` is the raw readiness JSON: scheduler mode (`scheduler_minutes`),
  machine-slot pools, base aliases.
- **Errors.** A 401 means a wrong key. A connection error that is not a 401
  means the daemon or the edge proxy is down: hand it to the operator.

The human-facing dashboard is `https://<factory-domain>/dashboard/`. It sits
behind SSO, so agents use the CLI.

## How the factory works

- **Scheduling.** Every 15 minutes a scheduler starts ticks: the daemon's
  per-repo scheduler when `PDF_SCHEDULER_MINUTES` is set, otherwise the
  systemd timer's fleet tick. A repo whose previous tick still runs is
  skipped; a per-repo pidfile arbitrates, so a manual `tick` can never
  double-run a lap. `health` says which mode is live (`scheduler_minutes`).
- **Chain.** A tick works one issue at a time and chains to the next claimable
  one after each lap. It stops after 6 laps or 12 minutes, whichever comes
  first; the in-flight lap always finishes, and the next tick continues.
- **Intake.** An issue is claimable when all of these hold:
  - it is open and its author is trusted: the repo owner, the factory's own
    GitHub account, or a login in `trusted_authors`;
  - it has no `skip_labels` label and no `factory:needs-info` label;
  - it has no ledger row, or an `in_progress` row below the attempt cap;
  - no foreign open PR claims it (`closes #N`);
  - every issue in its `Depends on: #a, #b` line is closed.

  Oldest first. Major `discovery` issues jump the queue; `minor` discoveries
  wait until no product issue is claimable.
- **Lap.** plan → implement → verify (CI checks + runtime and holdout scenarios)
  → review → squash-merge → close the issue. Each issue gets `attempts`
  (default 3); a failed attempt writes findings that the next attempt repairs.
- **Machine modes.** The lap's machine is created before the first stage, kept
  across repair rounds and deleted when the lap ends; a janitor reaps leftovers
  every scheduler pass. Plan and review keep bash, and the clone is reset after
  each of them.
- **Ledger.** The ledger is the source of truth; a delivered issue is never
  re-claimed. Issue states are `in_progress`, `merged`, `blocked` and
  `no_action`.
- **Blocked issues revive by themselves.** Each tick gives a blocked issue a
  fresh attempt budget. Two fuses stop this: at most 3 revives per issue per
  UTC day, and a stagnation breaker when the same failure repeats. When a fuse
  trips, the factory posts a FAILURE SUMMARY comment on the issue. Any `config`
  or `scenario` write resets both fuses for that repo (the "inputs epoch").
- **Spend ceilings.** `limits.daily_attempts` caps implement runs per repo
  per UTC day; `PDF_FLEET_DAILY_ATTEMPTS` (operator env, default off) caps
  them across the fleet. Reaching either stops the chain until the next UTC
  day (or the operator lifts it); the in-flight lap always finishes.

Lap outcomes, the daily and fleet ceilings, machine-slot waits and the
connection-blip cooldown are in
[references/operations.md](references/operations.md).

## Choosing `env.mode`

`onboard` writes `env.mode: "host"`. That is a safe file default, **not a
recommendation**: always write the config with the chosen mode
([Stage 2](references/onboarding.md)) before the first tick.

| mode | choose it when | needs | watch out |
|---|---|---|---|
| `host` | single-tenant repo; deps already on the host; quickest | nothing | plain processes on the factory host (inside the container on the Docker install); no isolation from that host; Docker is only whatever the VPS has, and its containers outlive the lap; avoid with outside contributors |
| `compose` | the repo already owns a compose file and the product needs its db/cache | Docker on the host; the compose file publishes the scenario ports on `127.0.0.1` | stages run inside the product's own compose service — the agent can reach those services but **cannot create new containers** (no docker socket); root-equivalent docker group; unavailable on the Docker install path |
| `instabox` | **the default machine lane; Docker inside** — choose it when the implement agent must start services (db/cache/queue/browser) | `INSTABOX_API_KEY`; `"snapshot": "shared-base"` | entry tier ≈ 5 concurrent machines |
| `boxd` | you need more concurrency than instabox, or already run boxd; **Docker Engine + Compose are preinstalled** | `BOXD_API_KEY`; `shared-base` | a repo still on the literal `factory-base-boxd-r1` lacks node and Chrome |
| `daytona` | already paying for Daytona; **Docker in the shared base** | `DAYTONA_API_KEY` with sandbox+snapshot write/delete scopes; `shared-base` | Tier 1/2 egress allowlist; ≈ 5 two-vCPU sandboxes; run `pdf-docker-up` if the daemon is down (the base is image-seeded because snapshot-seeded sandboxes are unprivileged) |
| `e2b` | already paying for E2B; single-process or embedded-DB apps; **Docker in the shared base** | `E2B_API_KEY`; `shared-base` | Hobby caps continuous runtime at 1 h and 10 concurrent; keep stage timeouts under ~50 min; if the daemon is not up, run `pdf-docker-up` |
| `instavm` | spill-over or last resort; **no shared base** (Docker only if you bake it) | `INSTAVM_API_KEY` **and a card on file even on Free**; per-repo bake | young platform; 3 GiB snapshot build disk; egress unverified |
| `docker-cloud` | **Docker inside**; the Docker install (no host KVM), or no local images; per-lap isolation | `DOCKER_ID` + `DOCKER_PAT` with `sandbox:use`; `shared-base` | metered (~$0.14/h); default 10 attempts/day; the janitor is account-scoped; `docker exec` may see the sandbox fs, not the container's |

**Docker and services — ask before choosing the mode.** Will the implement
agent need to start services (Postgres/MySQL, Redis, a queue, a browser farm)
while it develops? If yes, any machine lane on `shared-base` can do it: every
dev base bakes **Docker Engine + Compose** (`instabox`'s template, `boxd`'s
image and the `docker-cloud` kit ship it already; `daytona`/`e2b` get it from
the bake), so the agent can `docker run` / `docker compose up` exactly like a
laptop agent. On `e2b` and `daytona` the platform's init may not start the
daemon after a snapshot restore: run `/usr/local/bin/pdf-docker-up` first
(idempotent) or make the scenario `setup` do it. Docker Cloud has a known
`docker exec` caveat.
`instavm` has no shared base — add the Docker install to `env.instavm.bake` if
the product needs containers there and gate it with the platform smoke.
`compose` only exposes the product's own compose services; it does not give
the agent a general Docker daemon. `host` has no isolation and its containers
outlive the lap, so it is not a Docker lane for development. A product that
only needs an embedded database does not need Docker at all.

**Policy.** First apply the Docker rule above. Then, if a machine-platform key
is available, prefer a machine mode: `instabox` is the default lane, `boxd`
when you need more concurrency, `docker-cloud` on the Docker install,
`daytona`/`e2b` when already paying, `instavm` only after the gating smoke
(operator-run: `bin/smoke-machine-platforms.ts --platform instavm`;
`docs/execution-modes.md`). Use `host` only for a single-tenant repo with no
outside contributors and its deps already on the host. Use `compose` only when
the repo already owns a compose file (or will) and the host runs Docker. A repo
on `shared-base` needs **no per-repo bake**; never point a repo at a snapshot
name that does not exist.

`doctor` shows which platforms have a baked `shared-base`. A platform missing
there has no key or no base yet, so ask the operator rather than guessing.

Mode mechanics, snapshot rules and the onboarding stages are in
[references/onboarding.md](references/onboarding.md).
