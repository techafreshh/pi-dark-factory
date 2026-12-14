# Failure signatures

| receipt or error | meaning | action |
|---|---|---|
| `402 … insufficient_balance` / `insufficient_credits` on one model, others fine | that provider is out of credit; the chain fell back | tell the operator; switch the lineup if it persists |
| every model `402`/`401` → `BILLING HOLD`, repo paused | no model can run | operator tops up or fixes keys, then `unpause` |
| `429 … all clinepass keys are cooling` | the ClinePass weekly pool is spent | wait for the reset or have the operator add a key; fallbacks carry on |
| `review verdict unparseable after 5 re-asks — failing closed` | the reviewer model died mid-output; verify already passed | a re-lap usually recovers. If it repeats on good work, merge by hand and `unblock --prune` |
| `[runtime] server never became ready within 120s` | `start` or `readiness_path` wrong, or the app exits or binds wrong | watch one repair round; then `scenario --test` before touching the scenario or `readiness_seconds` |
| readiness fails with `In-box socket state: LISTEN` and a full Recv-Q | ghost server: `start` binds but never accepts | fix `start` (scenario-owned; the implementer can't), `--lint`, `--test`, write |
| verdict classified `INFRASTRUCTURE` | the transport or the host-side poll failed, not the app | retry the lap; don't repair the product |
| `machine … never reached running (state: suspended)` | platform auto-suspend | nothing, unless it repeats every lap |
| `machine unreachable` / ssh exit 255 once | gateway blip | nothing; repeated on every attempt means the machine or snapshot is sick, so report |
| `attempt N died fast to a connection-class error — cooling down` | model API or edge hiccup | nothing; the cooldown is automatic |
| `pi exited 127` | the pi binary is missing where the stage ran (machine snapshot or compose launcher) | report to the operator with the receipt; a server-side fix |
| `skipping SLUG: its config.json does not load` | a hand edit broke the file | operator fixes the file; the rest of the fleet keeps running |
| `skipping SLUG: expected secret X not set` | the config declares a product secret the repo does not have; NO lap ran and no attempt was spent | have the operator upload values (`secrets SLUG --file <local.env>`); the next tick resumes by itself |
| `machine gate failed (git push …)` | the box couldn't push the branch | `unblock --prune` once; if it recurs, report (token or credentials on the server) |
| `fleet daily attempt ceiling reached: X/Y` | the fleet-wide implement ceiling (`PDF_FLEET_DAILY_ATTEMPTS`) is spent for today (UTC); every repo stops | operator raises/lifts it in `factoryd.env` and restarts; the per-repo ceiling is `limits.daily_attempts` |
| `fleet daily cost ceiling reached` | the fleet-wide spend ceiling (`PDF_FLEET_DAILY_COST_USD`) is spent for today (UTC) | operator raises/lifts it in `factoryd.env` and restarts; the per-repo ceiling is `limits.daily_cost_usd` |
| `[e2e] …` in a verify failure | the authored browser suite failed — a real gate failure, not an infra skip | it routes into the repair loop; do NOT edit the suite from the agent (it lives server-side) |
| `[structure] … is already N lines (over the cap …) and this diff grows it …` (or a new file over the cap) | the structure gate rejected the change's shape: a new god file, a file crossing the cap, or growth of an over-cap file. Behavior may be fine; the structure is not | the repair loop must extract the named seam into a module and leave the entrypoint a caller. If it blocks, make the extraction the first plan step; never set `quality.enabled:false` to dodge it. See `docs/code-quality.md` |
| `acceptance walk: not run — no prd.md stored` | no acceptance contract exists | slice a backlog (`--create` stores it) or `prd SLUG --prd-file F` |
| `acceptance walk: not run — no runtime scenario configured` | the walk cannot serve the product | write `scenario.runtime` (onboarding Stage 3) |
| `daily acceptance cap (2) reached` | automatic walks are capped at 2/UTC day | a manual `acceptance SLUG` bypasses the cap (idle repo required) |
| `security scan … penthera` missing / unparsable report | the scanner failed; the scan fails closed and files nothing | operator installs the toolchain (`host-tools` / `shared-base`); a malformed report is not a product finding |
| `a tick is live for SLUG (repo lock held)` | a long verb (`bake`, `acceptance`, `security-scan`, `prove-gates`, `scenario --test`) was fired at a busy repo; HTTP 409 | wait for the tick to settle and retry; `status --repo SLUG` shows `in_flight` |
| `slot wait window (14 min) spent — request parked` | the repo's machine platform is at its cap; no lap ran and no attempt was spent | normal backpressure: the next tick adopts the parked request; `health` shows pools |
| `host-tools failed` | the VPS browser/scanner install failed (sudo/apt/network/browser download) | operator-run; report the tail |
| `post-merge regression: REGRESSION on main` | the factory re-probed merged main after a merge and filed a deduped issue | report-only; the chain continues. Treat the issue as a product bug |
