# Server-side operations

Name these to the operator with the exact command. Never improvise them. The
details are in the repo's `docs/operations.md`.

| need | operator command or action |
|---|---|
| deploy new factory code | `cd /home/factory/pi-dark-factory && sudo -u factory git pull --ff-only` (+ `bun install` if `package.json` changed), then `sudo systemctl restart pi-factoryd`. Restarts are safe mid-lap (`KillMode=process`); ticks load fresh code by themselves |
| provider keys, top-ups, new models | dashboard **Models → Add provider** (literal inline key, id that is not a pi built-in and has no `auth.json` entry), or the operator `POST /models/providers` (validates, smokes, backs up, atomic 600 — see [Model admin](#model-admin-add-a-provider-or-model)); check with `dark-factory models` |
| GitHub, InstaBox, boxd, Daytona, E2B, InstaVM, Docker Cloud (`DOCKER_ID` + `DOCKER_PAT`) or TinyFish keys | `/home/factory/factoryd.env` (600), then restart `pi-factoryd`. Daytona keys need the sandbox+snapshot write/delete scopes (a create-only key 403s every delete and the janitor silently can't reap) |
| ClinePass keys | `/home/factory/state/clinepass.keys`, one per line, live-reloaded |
| a repo's product credentials (Stripe, registry tokens) | `state/repos/SLUG/secrets.env` (600), `KEY=VALUE` lines, names declared in that repo's config. Prefer the remote upload (`secrets SLUG --file <local.env>`); a manual edit is fine for the operator. Never `factoryd.env`; never in a snapshot; never in a transcript |
| a repo's `secrets` NAMES declaration | `dark-factory config SLUG --json '{"secrets":[...]}'`, or edit `state/repos/SLUG/config.json` for anything non-allowlisted |
| a private repo's clone URL | add `origin_url` (an https URL carrying a token, or a test fixture) to `state/repos/SLUG/config.json` — it is outside the remote `config` allowlist, and the factory's gh account must also have access for issues/PRs |
| fleet-wide spend ceiling | `PDF_FLEET_DAILY_ATTEMPTS=<n>` and/or `PDF_FLEET_DAILY_COST_USD=<dollars>` in `/home/factory/factoryd.env` (0/unset = off), then restart `pi-factoryd`. They count implement stages / recorded model spend across every repo per UTC day; the per-repo ceilings are `limits.daily_attempts` and `limits.daily_cost_usd` |
| docker-cloud network policy | `PDF_DOCKER_CLOUD_NETWORK=allow-all\|deny-all` in `/home/factory/factoryd.env` (unset = the account policy), then restart `pi-factoryd` |
| bake a shared dev base (machine repos) | from the laptop: `dark-factory base ensure --platform <p> --yes --wait` (or `base bake --platform <p> --name factory-dev-<p>-r1 --wait`). Server-side fallback: `sudo -u factory -H bash -lc 'set -a; . /home/factory/factoryd.env; set +a; cd ~/pi-dark-factory && bun src/foreman.ts base bake --state-dir /home/factory/state --platform <instabox\|boxd\|daytona\|e2b\|docker-cloud> --name factory-dev-<platform>-r1'`. Seeds from the provider's richest stock image (instabox `agent-browser`, boxd default Ubuntu, daytona `daytona-medium`, e2b `base`, docker-cloud the `shell` kit), installs node/python/go/git/gh/bun/Docker Engine + Compose/pi plus Chromium + the e2e toolchain and penthera (and `/usr/local/bin/pdf-docker-up` for laps whose platform does not start the daemon), smokes every one, then records the snapshot under `shared-base.platforms.<platform>`. Use a new versioned name per bake (r2, r3) and keep the old as rollback. InstaVM is excluded (3 GiB snapshot build disk); Docker Cloud is included (the `shell` kit). |
| bake a repo snapshot (machine repos) | from the laptop: `dark-factory bake SLUG [--from BASE] [--name SNAPSHOT] --wait`. Server-side fallback: `sudo -u factory -H bash -lc 'set -a; . /home/factory/factoryd.env; set +a; cd ~/pi-dark-factory && bun src/foreman.ts bake SLUG --state-dir /home/factory/state'`. A per-repo bake **layers** the repo's `env.<platform>.bake` on the configured snapshot: a `shared-base` (or any base alias) boots that base, saves `<slug>-base` and switches the config to it; an empty snapshot boots the platform's first-bake seed; a literal enriches that repo-owned snapshot in place. It refuses to overwrite an alias or a shared base's physical snapshot. Prefer the shared base alone unless the repo needs its own environment layer |
| upgrade a shared base | `foreman base bake --platform <p> --name factory-dev-<p>-r2` (new versioned name). The command flips `shared-base.platforms.<p>`; the old snapshot stays as a rollback alias |
| `ui.enabled:false`, `acceptance.*` or other allowlisted config | patch it from the laptop with `dark-factory config SLUG --json '{...}'`; `ui`, `acceptance`, `discoveries`, `scheduling`, `limits`, `pi`, `secrets` and the rest are in the remote allowlist now |
| offboard a repo | `pause` it, move `state/repos/SLUG` aside, `cleanup`. Ledger rows stay as history |
| dashboard, backups, restore | `pi-factory-dashboard`, `pi-factory-backup.timer`, `bun bin/backup.ts list \| restore <id> <empty-dir>` |
| host browser/scanner toolchain | `dark-factory host-tools` installs Chromium, the `e2e` framework, agent-browser and penthera on the VPS. It uses passwordless `sudo -n` for apt and can run ~90 min; if the factory user has no sudo, the operator runs it as root. A `shared-base` machine repo already carries the toolchain |
| browser acceptance (e2e verify gate / PRD walk / security audit) | patch the repo config `{"acceptance":{"e2e":true,"prd_check":true,"security":true}}`. A `shared-base` repo already has the toolchain (Chromium + e2e + penthera); a host/compose repo runs `host-tools`, and a per-repo machine snapshot needs a re-`bake`. Then `acceptance SLUG` to walk the PRD once. Backlog slicing stores the PRD automatically; `prd` updates it without re-slicing. Details: `docs/acceptance.md` |

## Model admin (add a provider or model)

The dashboard's **Models → Add provider** can create a provider with a literal inline `apiKey`
when the id is not a pi built-in and has no `auth.json` entry. Those ids (and env-referenced or
keyless/OAuth providers) need the operator route; `smoke:true` is the default and a failed smoke
writes nothing. An optional `PDF_MODEL_HOSTS` allowlist in `factoryd.env` (comma-separated
hostnames; a leading `.` matches a suffix) restricts hosts for dashboard-created providers;
unset = any HTTPS host.

```bash
KEY=$(sudo grep '^FACTORY_API_KEY=' /home/factory/factoryd.env | cut -d= -f2-)
curl -sS -X POST http://127.0.0.1:8077/models/providers \
  -H "x-api-key: $KEY" -H 'content-type: application/json' \
  -d '{"id":"my-provider","baseUrl":"https://api.example.com/v1","api":"/chat/completions",
       "apiKeyEnv":"MY_PROVIDER_KEY",
       "models":[{"id":"model-id","contextWindow":131072,"maxTokens":65536}],"smoke":true}'
```

Use `"apiKeyEnv":"NAME"` instead of `apiKey` to store `"$NAME"`: set it in
`/home/factory/factoryd.env`, add the name to `PDF_MODEL_KEY_ENVS` unless it is one of
`ANTHROPIC_API_KEY` / `OPENROUTER_API_KEY` / `ZAI_API_KEY` / `DEEPSEEK_API_KEY`, and add it to
each machine-lane repo's `env.pass_env`. The daemon validates the roster, smokes every model,
backs up `models.json` and swaps it atomically (600); the dashboard can then edit the provider,
add model rows, smoke it, and assign it to stages.
