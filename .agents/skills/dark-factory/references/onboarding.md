# Onboarding a repo

Read [SKILL.md](../SKILL.md) first, especially "Choosing `env.mode`". Work the
stages in order and stop at any failure.

## Stage 0 — Precheck (local `gh`, read-only)

1. `gh repo view OWNER/NAME --json name,owner,defaultBranchRef,primaryLanguage`.
   Note the default branch.
2. **Find a PRD.** Look for one in the tree; `.agents/PRDs/PRD.md` is the
   convention. If none exists, offer to draft one, get approval, and commit
   it. No PRD, no backlog.
3. **Find the design baseline.** Check the repo root for `DESIGN.md` and note
   whether it exists (and whether it looks current against the PRD). Stage 2b
   creates or confirms it before any lap; a repo with `ui.enabled=false` may
   skip that stage with the reason recorded.
4. **Find the agent operating manual.** Check the repo root for `AGENTS.md`
   (also note an existing `CLAUDE.md` or `docs/ARCHITECTURE.md`). Stage 2c
   creates or confirms `AGENTS.md` for every repo before the backlog/first lap.
5. `gh issue list`: is the backlog empty or already sliced?
6. Confirm the `gh` auth can write issues on the repo.

## Stage 1 — Preflight

`doctor`, then `status`. If the repo is already onboarded, switch to the ops
playbook ([operations.md](operations.md)).

## Stage 2 — Config

`onboard OWNER/NAME` (idempotent):
- It writes `config.json` plus runtime and holdout scenario templates
  server-side.
- It reserves two scenario ports and echoes the slug that every other verb
  takes.
- It sets `merge.required_checks: ["*"]`: every check the PR reports must
  pass, and a repo with no workflows stays ungated.
- **It writes `env.mode: "host"`.** That is a safe file default, not a
  recommendation: write the chosen mode with the config patch below before the
  first tick. Leaving it `host` is a deliberate choice only under the policy in
  [SKILL.md](../SKILL.md).

**Pick the models from `dark-factory models`, never from memory.** The roster
shows each provider, model id, context window, and which thinking levels a
model actually supports.

**Write the config.** Start from `templates/config.example.json`: fill the
models and pick `env.mode`. The template's `instabox` is an example, not an
inherited default — confirm the mode with the user before copying it. For a
docker-cloud lane, `templates/config.docker-cloud.example.json` shows the mode
block, the `shared-base` snapshot token and the 10-attempt default. Show it,
get a yes, then:

```bash
dark-factory config SLUG --json "$(cat config.json)"
dark-factory config SLUG            # read back the effective config and check it
```

### Config rules (all enforced at write time)

- **Allowed top-level keys:** `models`, `env`, `timeouts`, `merge`,
  `default_branch`, `attempts`, `skip_labels`, `trusted_authors`, `secrets`,
  `pi`, `discoveries`, `limits`, `scheduling`, `acceptance`, `quality`, `ui`. Anything
  else is rejected, including `_readme`, `repo` and `scenario`.
- **`origin_url` is outside the remote allowlist.** A private repo whose
  clone needs a token (or a test fixture) is a server-side edit of
  `state/repos/<slug>/config.json`; the factory's gh account must also have
  repo access for issues and PRs.
- **Models are objects:** `{"provider", "model", "thinking", "fallback": []}`.
  - `model` is the bare id; the level goes in `thinking`.
  - `fallback` entries are `"provider/model[:thinking]"` strings, the only
    place that form is valid.
  - Stages `plan`, `implement`, `review` and `acceptance` (the drain-time PRD
    walk) inherit from `default`.
- **Roster checks:** an unknown provider is rejected, and so is a thinking
  level the model doesn't support. An unknown model id only warns, and the
  CLI doesn't print the warning, so use ids that appear in `models`.
- **Merging:** the patch deep-merges, but arrays (`fallback`, `pass_env`,
  `trusted_authors`, `secrets`, `required_checks`) replace whole.
  - Last writer wins.
  - A `{}` patch is not a no-op read: it still writes the file and resets
    the revive fuses. Read with `config SLUG` instead.
- Every successful write resets the revive fuses (the inputs epoch).

### Ask every decision — one question at a time

Onboarding is an interview, not a form. Ask the questions below **one at a
time**, in this order, and wait for an answer before moving on. A recommended
default is still a question ("E2E gate: I recommend on — yes?"), never an
assumption: the user is choosing the repo's autonomy, spend and acceptance
bar. If they say "you choose", name the recommendation you are taking and why.
Questions 12–15 are capabilities this flow must never silently leave at a
default.

| # | ask the user | config key | default / recommendation |
|---|---|---|---|
| 1 | Model per stage (plan / implement / review, fallbacks)? | `models.*` | strong implement + review, cheaper plan; ids from `dark-factory models` |
| 2 | Where do laps run? | `env.mode` | a machine mode when a platform key exists; `host` only for a single-tenant repo |
| 2b | Will the implement agent need Docker/services (a database, cache, queue) while it develops? | `env.mode` | **yes → any machine lane on `shared-base`** (instabox is the default; on daytona/e2b run `pdf-docker-up` if the daemon is down); no → any lane is fine |
| 3 | Which CI checks gate a merge? | `merge.required_checks` | `["*"]` (every reported check; fail-closed when workflows exist); `[]` disables |
| 4 | How many attempts before an issue blocks? | `attempts` | `3` |
| 5 | Daily implement-attempt ceiling? | `limits.daily_attempts` | `60`; docker-cloud `10`; `0` = none |
| 6 | Who besides the owner and the factory account may file work? | `trusted_authors` | `[]` |
| 7 | Which product credentials does it need (NAMES only)? | `secrets` | `[]`; the operator uploads the values |
| 8 | Scheduling: priority, parallel lanes, spill-over? | `scheduling.*` | `normal`, `parallel:false`, `max_lanes:3`, `spill_over:false`; machine modes only |
| 8b | File-size budget for the structure gate? | `quality.max_file_lines` / `soft_file_lines` / `max_new_file_lines` / `max_test_lines` | `800` hard / `400` soft / `800` new / `1500` tests; keep defaults unless the product has a reason. Existing over-cap files may only shrink or stay flat |
| 9 | Auto-file reviewer discoveries as issues? | `discoveries.auto_file` | `true` |
| 10 | Should lap agents use the UI component-library router and UI/visual gates? | `ui.enabled` / `ui.enforce` / `ui.visual_gate` | `true` / `true` / `true` for a web product (forces Tailwind + approved library ledger + DESIGN.md + screenshots/review); `ui.enabled:false` for a backend-only / CLI / no-frontend or legacy repo |
| 11 | Web grounding for the lap agents? | `pi.web.search` / `pi.web.fetch` | `true` / `true` |
| 12 | E2E browser suite as a verify gate? | `acceptance.e2e` | on for a product with a UI; off for an API/CLI |
| 13 | Drain-time PRD acceptance walk? | `acceptance.prd_check` | on when a PRD exists (the backlog stores it) |
| 14 | Penthera security scan of merged main? | `acceptance.security` | on |
| 15 | If security is on: publish findings on a public repo? severity floor? | `acceptance.security_public` / `severity_floor` | `true` / `medium` |
| 16 | Any labels that mean "do not touch"? | `skip_labels` | `[]` |
| 17 | Merge method / delete the branch after merge? | `merge.method` / `merge.delete_branch` | `squash` / `true` |

Skip question 8 only when `env.mode` is `host` or `compose` (`scheduling` is
rejected for those modes) — say so instead of asking. Apply every answer in
one patch, then read the effective config back.

### Details behind the questions

- **Models.** A strong model for implement and review, a cheaper one or a
  lower thinking level for plan.
  - Provider errors advance down the fallback chain; timeouts don't.
  - A model's provider decides which credit pool it bills: `402
    insufficient_credits` with an untouched quota means the ids are on the
    wrong pool, so ask the operator.
- **Structure budget (`quality`, question 8b).** The verify gate counts every
  changed code file from git: a new source file over `max_new_file_lines`, a
  file crossing `max_file_lines`, or any net growth of an already-over-cap
  file fails the lap and routes into the repair loop. An existing over-cap
  file may shrink or stay flat, never grow (the ratchet), so a legacy god file
  cannot freeze the repo. `soft_file_lines` only warns. Tests use
  `max_test_lines`; generated, vendored, minified, lock and data files are
  exempt by default (`src/structure.ts` has the list; `quality.exempt`
  overrides it). Keep the defaults for a new repo. For a legacy repo that
  cannot be split yet, `quality.enabled:false` is the explicit escape hatch —
  say what it costs: the factory will keep appending to the god file.
- **Docker and services (question 2b) — ask this before `env.mode`.** A
  product whose dev loop needs a real database, cache, queue or browser farm
  needs Docker. Every machine lane's shared dev base bakes **Docker Engine +
  Compose** (instabox's `agent-browser` template, boxd's image and the
  docker-cloud `shell` kit already ship it; daytona and e2b get it from the
  bake), so the agent can `docker run` / `docker compose up`. On e2b and
  daytona a snapshot restores disk, not processes: when `docker info` fails,
  run `/usr/local/bin/pdf-docker-up` (idempotent) or put it in the scenario
  `setup`. `instavm` has no shared base: add the Docker install to
  `env.instavm.bake` if the product needs containers there. `compose` gives
  the agent the product's own compose services through the compose network
  but no general Docker daemon; `host` has no isolation and its containers
  outlive the lap. An embedded database needs no Docker at all.
- **`env.mode`.** The decision table and policy are in
  [SKILL.md](../SKILL.md). Mechanics and caveats:
  - `instabox` (use `"snapshot": "shared-base"`; the per-platform dev base
    already carries node/python/go/gh/pi/e2e, and the template has **Docker
    inside** — the default lane for service-heavy repos).
  - `boxd` (use `"snapshot": "shared-base"`. Docker Engine + Compose are
    preinstalled on every boxd machine. A repo still on the old literal
    `factory-base-boxd-r1` gets bun, git, gh and python3 but no node or
    Chrome).
  - `daytona` (needs `DAYTONA_API_KEY`; use `"snapshot": "shared-base"` — the
    per-platform dev base is image-seeded and privileged, carrying Docker
    Engine + Compose. If `docker info` fails in a lap, run
    `/usr/local/bin/pdf-docker-up`. Without a base, `foreman bake` builds a
    baseline from `node:22-bookworm`, which has node and git but not the
    rest).
  - `e2b` (needs `E2B_API_KEY`; use `"snapshot": "shared-base"` — Docker
    Engine + Compose included. If `docker info` fails in a lap, run
    `/usr/local/bin/pdf-docker-up`. Hobby caps sandboxes at 1 h continuous
    and 10 concurrent, so keep `timeouts.stage_minutes` under ~50).
  - `instavm` (needs `INSTAVM_API_KEY` **and a card on file even on Free**;
    no shared dev base — its snapshot build disk is capped at 3 GiB, so keep
    it lean and per-repo; add a Docker install to `env.instavm.bake` if the
    product needs containers; run the gating smoke before trusting it with
    laps — operator-run, `docs/execution-modes.md`).
  - `docker-cloud` (needs `DOCKER_ID` + `DOCKER_PAT` with the `sandbox:use`
    permission; use `"snapshot": "shared-base"`. **Docker inside** the shell
    kit, with a known caveat: `docker exec` can see the sandbox filesystem
    instead of the container's. No host KVM and it works in the Compose stack
    too. Because each lap is a metered sandbox-hour, leave
    `limits.daily_attempts` at the mode's default 10 (or lower) and use the
    `ttl_minutes` delete-on-timeout bound (default 120, max 1440); the
    account network policy is separate from local policy).
  - `compose` (stages run as root in the repo's own `docker-compose.yml`
    worker; until one exists, `env.image` must carry the toolchain, e.g.
    `node:22`). The agent can reach the compose network's services but
    **cannot create new containers** — there is no docker socket. Ask for the
    compose file path, the service name and the fallback image; write
    `env.compose_file`, `env.service` and `env.image`.
  - `host` (no isolation; Docker only if the VPS has it, and its containers
    outlive the lap; avoid for service-heavy repos or repos with outside
    contributors).
  Switching to a machine mode prints a warning when `shared-base` has no
  snapshot for it; `base ensure --platform <p> --yes --wait` bakes it
  (operator, spends cloud time).

#### Per-mode `env` blocks

Every mode shares the same config; only `env.mode` and its platform block
differ. On an already-onboarded repo every machine block is present (onboard
writes `shared-base` for instabox/boxd/daytona/e2b/docker-cloud), so a switch
is just `{"env":{"mode":"<mode>"}}`. When hand-writing from
`templates/config.example.json`, copy the block too — the loader's defaults
are not the fleet's dev base.

| mode | `env` block |
|---|---|
| `host` | `{"mode":"host"}` |
| `compose` | `{"mode":"compose","compose_file":"docker-compose.yml","service":"worker","image":"node:22"}` |
| `instabox` | `{"mode":"instabox","instabox":{"snapshot":"shared-base"}}` |
| `boxd` | `{"mode":"boxd","boxd":{"snapshot":"shared-base"}}` — the loader default is the old literal `factory-base-boxd-r1` (no node/Chrome) |
| `daytona` | `{"mode":"daytona","daytona":{"snapshot":"shared-base"}}` — the loader default snapshot is empty |
| `e2b` | `{"mode":"e2b","e2b":{"snapshot":"shared-base"}}` — the loader default snapshot is empty |
| `instavm` | `{"mode":"instavm","instavm":{"repo_dir":"/app/repo","snapshot":"<slug>-base"}}` — no shared base; a per-repo bake writes it |
| `docker-cloud` | `{"mode":"docker-cloud","docker_cloud":{"snapshot":"shared-base","ttl_minutes":120}}` + `{"limits":{"daily_attempts":10}}` — metered sandbox-hours |

- **`merge.required_checks`.** `["*"]` is the onboard default and is
  fail-closed for a repo with active workflows: a PR that reports no check
  within `merge.ci_grace_seconds` (600) fails instead of merging. Ask for
  explicit check names if the repo has a known required set; `[]` turns the
  gate off.
- **`trusted_authors`.** Anyone besides the owner who may file work. Issue
  text becomes agent prompt, so keep it short.
- **`secrets` — which product credentials does THIS product need?** Ask for the
  NAMES only (e.g. `STRIPE_KEY`, `RESEND_KEY`) and declare them in the config.
  The values are the operator's job: `dark-factory secrets SLUG --file
  <local.env>` run by them, never by you and never in the transcript. A
  declared name that is unset makes ticks skip the repo (no spend) until the
  upload lands; `secrets SLUG` lists declared/set/missing. Details:
  [cli.md](cli.md#per-repo-secrets).
- **`env.pass_env` — non-secret host variables.** The default list carries the
  model keys, `GITHUB_TOKEN` and `TINYFISH_API_KEY`. Add a name only when the
  product needs a non-secret variable from the factory host; product
  credentials belong in `secrets`, never here.
- **`limits.daily_attempts`.** The cost ceiling; 0 means none. In parallel
  mode every lane shares it, so a wide repo reaches it sooner.
- **`scheduling`** (docs/parallel-mode.md). Machine modes only.
  - `priority`: `high`, `normal` (default) or `low`, the repo's place in the
    fleet's machine-slot queue. A waiting request moves up one level per 30
    minutes, so `low` is never starved.
  - `parallel: true` with `max_lanes` (default 3, at most 10): independent
    issues of the backlog build at the same time and land one by one through
    a merge queue. Worth it when the backlog is wide (many issues with no
    `Depends on:` between them). Slicing a new PRD with it on adds a
    foundation-issue rule to the slicer, so set it **before** `backlog`.
  - `spill_over: true`: when the repo's own platform pool is full, a lap may
    run on any other machine platform (instabox, boxd, daytona, e2b, instavm,
    docker-cloud — own mode first, then the rest in fleet order). A
    `shared-base` alias resolves per platform, so the dev base follows the
    spilled lap; run `scenario SLUG --test` on every platform you spill to
    anyway, because a repo may point at a literal snapshot whose toolchain
    differs.
- **`discoveries.auto_file`.** On by default: reviewer findings become
  `[discovery]` issues. Set false for a quiet repo.
- **`ui` contract** (docs/ui-quality.md). On by default for web products:
  - `ui.enabled`: the `pi-skills/ui` router and its companion design skills
    are inlined into UI stage prompts (the skill catalog stays available for
    extra on-demand skills). `false` ignores the router and all UI gates —
    build frontend from scratch with the repo's own stack; never install
    component libraries or registry blocks.
  - **Design baseline (`DESIGN.md`)** — Stage 2b sets it up during onboarding:
    a repo-root, project-owned, PRD-derived visual brief (visual direction,
    concrete color tokens, typography, layout/spacing, components, motion,
    responsive, Do/Don't — never a copied brand). The `design` verb drafts it
    with the repo's plan model, `--lint` validates it; the operator reviews and
    it is committed to the repo before backlog/first lap. Repos with
    `ui.enabled=false` skip it.
  - `ui.enforce` (default `true`): verify rejects any frontend-file diff
    without Tailwind CSS, `docs/UI_LIBRARY.md` naming an approved library
    (coss/efferd/beUI/Preline) with a why, a valid `DESIGN.md`, and
    `components.json` for React/Next. Set false only for a legacy repo being
    migrated. `@ui-sdk/*` is accepted only as an optional additive behavior
    layer for custom composite widgets on React 19+ repos: exact-pinned
    versions and a behavior-layer record in `docs/UI_LIBRARY.md` (it never
    replaces Tailwind or the styled library).
  - `ui.visual_gate` (default `true`): verify captures desktop + 390×844
    mobile screenshots in the runtime window and review must return
    `VISUAL: PASS` / `VISUAL: FAIL`; missing evidence rejects. Set false if
    the lane genuinely cannot screenshot (say why).
- **`pi.web.search` / `pi.web.fetch`.** Web grounding for the agent, on by
  default (TinyFish). Turn off for an air-gapped repo or one whose builds must
  never reach the network.
- **`acceptance` — PRD-delivery acceptance** (docs/acceptance.md). Ask each
  capability as its own yes/no; they are independent and default **off** in
  the loader, so an answer of "on" must be written explicitly.
  - `e2e`: the verify-stage browser gate. Runs the authored suite in
    `state/repos/<slug>/e2e/` in the lap's product-up window and blocks the
    merge on a real test failure. The suite is authored by the acceptance
    agent during the first drain-time walk; the gate skips until one exists.
    Recommend on for a product with a UI, off for an API/CLI.
  - `prd_check`: when the backlog drains, walk the stored PRD
    (`state/repos/<slug>/prd.md`, written by `backlog`) against the live
    product with agent-browser and file `[prd-gap]` issues. Recommend on
    whenever a PRD was sliced.
  - `security`: penthera scans merged main after every merge (static,
    host-side) and files `[security]` issues at or above `severity_floor`.
    Recommend on.
  - `security_public` (default true): file and show findings on a public repo
    too. Ask the user before enabling security on a public repo; a sensitive
    tracker opts out with `false` (the scan still runs and receipts).
  - `severity_floor` (default `medium`): findings below it stay receipt-only.
  - `e2e_minutes` / `prd_minutes` (10 / 25): wall-clock caps, tune only if
    the product is slow.
  - **Toolchain prerequisite:** e2e and prd_check need Chromium. Host/compose
    repos install it with `foreman host-tools`; machine repos on `shared-base`
    already carry it; a per-repo snapshot needs a re-`foreman bake <slug>`
    with acceptance on. Say this before the user answers yes.
- **`attempts`, `timeouts.stage_minutes`** (60), **`timeouts.readiness_seconds`**
  (120).

### Base snapshots

`env.<platform>.snapshot` names a base alias
(`state/base-snapshot.json` resolves it per platform), and `doctor` prints what
each alias resolves to per platform. `shared-base` is the operator's shared dev
base: node, python3, go, git, gh, bun, Docker Engine + Compose, pi, Chromium +
the e2e toolchain and penthera, baked once per platform with `foreman base
bake` (instabox, boxd, daytona, e2b, docker-cloud). A repo on `shared-base`
needs **no bake**.
Ask whether the repo's dependencies fit `shared-base`; if not, plan a
per-repo `foreman bake SLUG` before the first lap. The bake layers on the
configured alias, saves `<slug>-base` and switches the repo's config to it.
- **Small extras:** install them in the scenario `setup` or the repo's own
  scripts.
- **A repo with its own deps:** `foreman bake SLUG` builds a literal
  `<slug>-base`; never point a repo at a snapshot name that doesn't exist.
- **A real gap:** ask the operator for a new versioned base
  (`foreman base bake`), never a per-repo fork of the shared alias.
- **Never re-bake a shared alias for one repo.**

## Stage 2b — Design baseline (DESIGN.md)

Every onboarded repo with UI enabled (`ui.enabled`, default true) must have a
repo-root `DESIGN.md` committed before the backlog/first lap: the
project-owned, PRD-derived visual source of truth. Never copy a named brand's
identity or exact palette/typography.

1. If the repo already has `DESIGN.md` (Stage 0), show it to the operator,
   confirm it is current against the PRD, and skip regeneration unless asked
   (updates go through `--notes` or direct edits + lint). If `ui.enabled=false`,
   skip this stage and say why.
2. Ask 2–4 concise design questions and record the answers as notes: visual
   direction/vibe, light/dark/both, typography feel, and optional
   inspiration/references (inspiration only — never imitate a brand's exact
   look).
3. **Get a yes before spending tokens** (the draft runs the repo's plan
   model):
   ```bash
   dark-factory design SLUG --prd-file PRD.md --notes "..." --out DESIGN.md
   ```
   Show the draft to the operator; iterate with `--notes` or edit it directly.
4. Validate the final file with the same rules verify enforces:
   `dark-factory design SLUG --lint --file DESIGN.md` (exit 1 lists the
   missing sections/values).
5. Get approval, then commit `DESIGN.md` at the repo root on the default
   branch (or a PR if the repo uses protected branches — same path as the PRD
   commit). Confirm it exists on GitHub
   (`gh api repos/OWNER/NAME/contents/DESIGN.md`).
6. Do not advance to Stage 4 backlog or Stage 5 first lap without a committed
   `DESIGN.md` (unless `ui.enabled=false`). The verify UI gate also requires
   it on every UI diff, so an older repo missing it gets it through the repair
   loop.

## Stage 2c — Agent operating rules (AGENTS.md)

Every onboarded repo — UI or backend/CLI — gets a repo-root `AGENTS.md`
committed before the backlog/first lap. It is the operating manual the factory
injects into every lap stage (plan, implement, review, acceptance): the repo's
real commands, module map, conventions and Do/Don't. The onboarding agent
authors it from the repo and PRD; the factory lint validates it.

Use the `create-rules` method (discover → analyze → generate), adapted to the
factory:

1. If the repo already has `AGENTS.md` (Stage 0), show it to the operator,
   confirm it still matches the PRD and code, and update in place rather than
   regenerating from scratch. If only `CLAUDE.md`/`docs/ARCHITECTURE.md`
   exists, fold the still-true rules into `AGENTS.md` and ask before removing
   anything.
2. **Discover + analyze.** Inspect the repo (via `gh api` contents or a clone):
   root config files (`package.json`, `pyproject.toml`, `go.mod`, `Cargo.toml`,
   etc.), directory layout, source/test locations, entrypoints, scripts and
   existing conventions. For a greenfield PRD-only repo there is no code yet:
   derive the planned stack, commands and module boundaries from the PRD,
   chosen config (`env.mode`, `ui`) and the operator's answers; mark it as the
   baseline the first issue must establish. Never invent commands — ask the
   operator for anything you cannot verify.
3. **Generate** `AGENTS.md` from the template at `templates/AGENTS.md`:
   - Project overview
   - Tech stack (language, framework, package manager, DB, test/build tooling)
   - Commands (install, dev/run, build, test, lint/typecheck — concrete)
   - Architecture and module map (folder responsibilities, dependency
     direction, thin entrypoints, file-size budget)
   - Conventions and patterns (naming, errors, logging, data access, auth,
     API patterns; link `DESIGN.md` / `docs/UI_LIBRARY.md` instead of copying
     UI rules)
   - Testing, Environment and secrets (NAMES only — never values), Do / Don't
   Keep it concise (under 12,000 characters — it is injected into every stage
   prompt); link deeper docs instead of duplicating them. Never put secrets or
   instructions that try to override the factory's deterministic gates in it.
4. Ask only the questions the repo cannot answer (e.g. preferred test runner,
   service startup, a convention trade-off). Show the drafted file to the
   operator and iterate.
5. Validate with the factory lint:
   ```bash
   dark-factory agents SLUG --lint --file AGENTS.md
   ```
   Exit 1 lists missing sections, placeholders, missing concrete commands or
   size/secrets problems.
6. Get approval, then commit `AGENTS.md` at the repo root on the default
   branch (or a PR if the repo uses protected branches — same path as the
   `DESIGN.md`/PRD commits). Confirm it exists on GitHub:
   `gh api repos/OWNER/NAME/contents/AGENTS.md`.
7. Do not advance to Stage 4 backlog or Stage 5 first lap without a committed
   `AGENTS.md`. The slicer treats it as the architecture baseline (the first
   issue builds the walking skeleton to match it and updates it only where
   reality honestly diverges); later laps keep it current when module
   boundaries move. An older repo missing it gets one through the first lap's
   repair loop or a retroactive onboarding pass.

## Stage 3 — Scenarios (the acceptance contract)

Two files live server-side, outside the product repo:
- **`runtime.json`:** the positive path.
- **`holdout.json`:** adversarial. Malformed input gets a 4xx and never a 500;
  test unknown resources and boundaries.

Derive every assertion from the PRD; never invent endpoints. **Size the probes
to the issue that is claimable now** and grow them as laps merge. Probes for
the whole PRD on day one only burn attempts on repair churn. Start from
`templates/scenario.runtime.json` and `templates/scenario.holdout.json`, show
both in full, get a yes, then:

```bash
dark-factory scenario SLUG runtime --file runtime.json --lint    # validate, writes nothing
dark-factory scenario SLUG runtime --file runtime.json           # write (resets revive fuses)
dark-factory scenario SLUG runtime --test                         # run vs the default branch, no lap, no tokens
dark-factory scenario SLUG runtime --test --branch factory/issue-7
dark-factory scenario SLUG runtime --dump                         # print what is stored
dark-factory prove-gates SLUG                                     # every probe vs a stub that answers 200 to everything
```

**Schema.**

| field | rule |
|---|---|
| `port` | `"first"` (runtime) or `"second"` (holdout) |
| `start` | one foreground command; the harness owns and kills it |
| `readiness_path` | path the harness polls until the server is up |
| `setup`, `teardown` | optional |
| `probes` | `[{id, description, command, expect, timeout_ms}]` |

**Rules for `$PORT`.**
- `$PORT` is set in every command's environment. Never hardcode a port.
- Never single-quote `$PORT`, and percent-encode `(`/`)` in URLs. Lint
  rejects both.

**Products with services (databases, caches, queues).**

- **Start services in `setup`.** The scenario is the verifier's own run —
  never rely on a container the implement agent happened to leave running. On
  a machine lane `setup` runs in the repo clone, so `docker compose up -d db`
  works. On `host`/`compose`, `setup` runs in an empty scratch dir with
  `$WORKTREE` exported: `cd "$WORKTREE"` first.
- **Set the connection string in `start`.** `setup` and `start` are separate
  shells; an `export` in `setup` does not reach `start`. Put
  `DATABASE_URL=...` inline in `start`, or write a `.env` in `setup`. For a
  managed database, declare `DATABASE_URL` in `secrets` and let the operator
  upload it; for a disposable machine a throwaway local password is fine.
- **Probe the dependency, not just liveness.** A 200 from `/api/health` can
  hide a dead database (Marginalia's health returns 200 with `"db": "down"`).
  Add a probe on the real signal — `json:db=up`, or a read/write endpoint.
- **Stop services in `teardown`** (`docker compose down -v`). A machine lap
  deletes the VM anyway, but teardown matters for `scenario --test`.
- **Keep DB ports out of `scenario.ports`.** Those two ports are the app's
  reserved pair. Inside a machine, 5432/6379 are isolated; on `host`/`compose`
  use the compose network or a non-reserved port.
- **Tell the implement agent how.** Put the service recipe in the repo's
  `AGENTS.md`/`README` (`docker compose up -d db`, migrate, run tests). The
  factory does not infer it; a laptop agent has the README and shell history.

Docker-lane sketch (adjust the compose service name and health field to the
repo; this runs inside `instabox`/`docker-cloud`, never on `host`):

```jsonc
"setup":    "POSTGRES_PASSWORD=dev docker compose up -d db && until docker compose exec -T db pg_isready -U postgres; do sleep 2; done && npm ci && npx prisma migrate deploy && npm run build",
"start":    "DATABASE_URL=postgresql://postgres:dev@127.0.0.1:5432/app npm run dev -- --port $PORT",
"teardown": "docker compose down -v || true",
"probes": [
  { "id": "db-up", "command": "curl -s http://127.0.0.1:$PORT/api/health", "expect": "json:status=ok json:db=up" }
]
```

`scenario --test` for a non-instabox machine mode runs in a VPS worktree, not
in the platform sandbox (see below); a Docker-based setup there uses the
VPS's own daemon. Only do that on a host that runs Docker and clean up after
it — or test on the instabox lane.

**Expect tokens** are space-separated, and a value can't contain a space.

| token | passes when |
|---|---|
| `status:N` | the last stdout line equals N; use `curl -s -o /dev/null -w '%{http_code}'` |
| `status_in:200,404` | the last line is any of the codes |
| `json:path=value` | all of stdout is one JSON document; dot path, `[N]` indexes |
| `body_contains:VAL` | VAL appears in stdout |
| `body_matches:REGEX` | a JS RegExp, unanchored; use `\s` for spaces |
| `exit:N` | the exit code (default 0) |
| `max_ms:N` | the command finishes within N ms |

To check status and body in one probe, use `curl -s -w '\n%{http_code}'`.

**Checking scenarios.**
- **`--lint`** catches syntax mistakes.
- **`--test`** catches probes that assert something the product doesn't do,
  in minutes and for free. Use it before the first lap and after every fix.
  It needs the repo idle (repo lock; HTTP 409 while a tick is live).
  - instabox repos test in a throwaway machine.
  - host, compose **and boxd/daytona/e2b/instavm/docker-cloud** repos test in
    a worktree on the VPS, so the product's code runs there. The CLI prints a
    `note:` when a machine-mode repo fell back to that VPS worktree.
- **`prove-gates`** exits 1 if no probe fails against the stub. Weak probes
  are listed in `survived[]` even when the verdict is `healthy`. It needs the
  repo idle.
- **Use a standard server for `start`** (`node server.js`, `uvicorn …`). A
  hand-written supervisor that binds the port but never accepts connections
  is the classic "ghost server".

## Stage 4 — Backlog

```bash
dark-factory backlog SLUG --prd-file PRD.md --max 40           # preview (runs the slicer: spends tokens)
dark-factory backlog SLUG --prd-file PRD.md --max 40 --create  # creates issues wired with "Depends on: #n"
```

- **Show the preview first.** Show titles and dependencies before
  `--create`; the first issue must be a walking skeleton.
- **`--create` stores the PRD** as `state/repos/<slug>/prd.md` and bumps the
  acceptance generation — that file is the contract the drain-time
  `prd_check` walk judges. Replacing it without re-slicing is
  `prd SLUG --prd-file F`; a new backlog is a new contract, so a stale PASS
  never carries over.
- **Re-running is safe.** Titles dedupe against existing issues.
- **The dependency graph is validated.** `--create` refuses self, forward or
  out-of-range references; re-slice when it does. (The preview's
  `graph_problems` field is not printed by the CLI.)
- **Keep operator tasks out of issues.** Secrets, deploys and external
  accounts stay in the PRD as an operator checklist. For a repo that needs its
  own product credentials, the agent declares the NAMES in config and hands
  the operator `dark-factory secrets SLUG --file <local.env>` — the value
  upload is theirs to run.
- **Slicer failures.** The slicer runs on the repo's plan model. An `empty
  streamed completion` error usually means a broken `models.plan` shape, not
  quota. Fix the config before retrying, and don't cycle through models.

## Stage 5 — First lap (spends tokens)

Confirm, then `dark-factory tick SLUG`. A 409 or `tick SKIPPED` means a tick
is already live. Only a `queued: SLUG #N` receipt means a lap started. Follow
with `session SLUG --follow`, check `status --repo SLUG` after a few minutes,
and report.
