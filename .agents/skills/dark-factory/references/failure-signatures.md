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
