# Onboarding a repo

Read [SKILL.md](../SKILL.md) first, especially "Choosing `env.mode`". Work the
stages in order and stop at any failure.

## Stage 0 — Precheck (local `gh`, read-only)

1. `gh repo view OWNER/NAME --json name,owner,defaultBranchRef,primaryLanguage`.
   Note the default branch.
2. **Find a PRD.** Look for one in the tree; `.agents/PRDs/PRD.md` is the
   convention. If none exists, offer to draft one, get approval, and commit
   it. No PRD, no backlog.
3. `gh issue list`: is the backlog empty or already sliced?
4. Confirm the `gh` auth can write issues on the repo.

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
  `pi`, `discoveries`, `limits`, `scheduling`, `acceptance`. Anything else is
  rejected, including `_readme`, `repo`, `scenario` and `ui`. `ui.enabled:false`
  is a server-side edit.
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

### Decisions to walk with the user

- **Models.** A strong model for implement and review, a cheaper one or a
  lower thinking level for plan.
  - Provider errors advance down the fallback chain; timeouts don't.
  - A model's provider decides which credit pool it bills: `402
    insufficient_credits` with an untouched quota means the ids are on the
    wrong pool, so ask the operator.
- **`env.mode`.** The decision table and policy are in
  [SKILL.md](../SKILL.md). Mechanics and caveats:
  - `instabox` (use `"snapshot": "shared-base"`; the per-platform dev base
    already carries node/python/go/gh/pi/e2e).
  - `boxd` (use `"snapshot": "shared-base"`. A repo still on the old literal
    `factory-base-boxd-r1` gets bun, git, gh and python3 but no node or Chrome).
  - `daytona` (needs `DAYTONA_API_KEY`; use `"snapshot": "shared-base"` — the
    per-platform dev base. Without it, `foreman bake` builds a baseline from
    `node:22-bookworm`, which has node and git but not the rest).
  - `e2b` (needs `E2B_API_KEY`; use `"snapshot": "shared-base"`. Hobby caps
    sandboxes at 1 h continuous and 10 concurrent, so keep
    `timeouts.stage_minutes` under ~50).
  - `instavm` (needs `INSTAVM_API_KEY` **and a card on file even on Free**;
    no shared dev base — its snapshot build disk is capped at 3 GiB, so keep
    it lean and per-repo; run the gating smoke before trusting it with laps —
    operator-run, `docs/execution-modes.md`).
  - `docker-cloud` (needs `DOCKER_ID` + `DOCKER_PAT` with the `sandbox:use`
    permission; use `"snapshot": "shared-base"`. No host KVM and it works in
    the Compose stack too. Because each lap is a metered sandbox-hour, leave
    `limits.daily_attempts` at the mode's default 10 (or lower) and use the
    `ttl_minutes` delete-on-timeout bound; the account network policy is
    separate from local policy).
  - `compose` (stages run as root in the repo's own `docker-compose.yml`
    worker; until one exists, `env.image` must carry the toolchain, e.g.
    `node:22`).
  - `host` (no isolation; avoid for repos with outside contributors).
- **`trusted_authors`.** Anyone besides the owner who may file work. Issue
  text becomes agent prompt, so keep it short.
- **`secrets` — which product credentials does THIS product need?** Ask for the
  NAMES only (e.g. `STRIPE_KEY`, `RESEND_KEY`) and declare them in the config.
  The values are the operator's job: `dark-factory secrets SLUG --file
  <local.env>` run by them, never by you and never in the transcript. A
  declared name that is unset makes ticks skip the repo (no spend) until the
  upload lands; `secrets SLUG` lists declared/set/missing. Details:
  [cli.md](cli.md#per-repo-secrets).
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
- **`pi.web.search` / `pi.web.fetch`.** Web tools for the agent, on by default.
- **`attempts`, `timeouts.stage_minutes`** (60), **`timeouts.readiness_seconds`**
  (120).

### Base snapshots

`env.<platform>.snapshot` names a base alias
(`state/base-snapshot.json` resolves it per platform), and `doctor` prints what
each alias resolves to per platform. `shared-base` is the operator's shared dev
base: node, python3, go, git, gh, bun, pi, Chromium + the e2e toolchain and
penthera, baked once per platform with `foreman base bake` (instabox, boxd,
daytona, e2b, docker-cloud). A repo on `shared-base` needs **no bake**.
- **Small extras:** install them in the scenario `setup` or the repo's own
  scripts.
- **A repo with its own deps:** `foreman bake SLUG` builds a literal
  `<slug>-base`; never point a repo at a snapshot name that doesn't exist.
- **A real gap:** ask the operator for a new versioned base
  (`foreman base bake`), never a per-repo fork of the shared alias.
- **Never re-bake a shared alias for one repo.**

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
  - instabox repos test in a throwaway machine.
  - host, compose **and boxd/daytona/e2b/instavm/docker-cloud** repos test in
    a worktree on the VPS, so the product's code runs there.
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
