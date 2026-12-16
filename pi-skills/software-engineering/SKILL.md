---
name: software-engineering
description: How the factory expects code to be structured — module boundaries, file/function budgets, splitting god files by seam, dependency direction, and behavior-preserving refactors. Consult BEFORE planning, implementing or reviewing any code change, especially when a new feature could grow an entrypoint, a route file, a component, or a service file; when the issue mentions refactor, cleanup, split, modularize or architecture; or when verify's structure gate rejects a lap. The verify gate enforces the budgets; this skill is how to satisfy them without making the code worse.
---

# Software engineering: modules, budgets, seams

The factory's behavioral gates prove the product works. This skill is about
the other half: keeping the codebase one an agent can still read, change and
parallelize. Every lap is judged against it — verify measures line budgets,
review judges responsibility boundaries, and the repo's committed `AGENTS.md`
(created at onboarding, or by the first issue for legacy repos) carries its
module map into every lap stage's brief.

## The law

1. **A file is a module boundary, not a bucket.** A file should have one
   reason to change. If you cannot name its responsibility in one sentence,
   it is already two modules.
2. **Entrypoints compose; domain modules own behavior.** `app.ts` /
   `main.py` / `App.tsx` / `main.go` register, wire and route. They do not
   contain business rules, SQL, validation and serialization for the whole
   product.
3. **Split by seam, never by line count.** A seam is a domain, a feature, an
   adapter, a transport boundary or an ownership boundary. `part1.ts` /
   `part2.ts` is not a refactor; it is the same god file with more imports.
4. **Dependencies point inward.** Transport (HTTP/CLI/UI) → application
   (use cases) → domain (rules) → adapters (DB/queue/vendor). The domain never
   imports the framework, the request object or the database client.
5. **Shared utilities are earned by a second caller.** Do not pre-extract
   helpers for one use. Do not create an abstraction with exactly one
   implementation and no second behavior.
6. **Deep modules beat shallow ones.** A small interface hiding a substantial
   implementation is better than many tiny pass-through files. Split for
   ownership and change isolation, not to make a file count go up.

## Budgets (defaults; a repo's `quality` block overrides)

| file kind | soft (warn) | hard (fail) |
|---|---:|---:|
| source | 400 | 800 |
| a file the diff CREATES | — | 800 |
| test / spec | ~1,005 | 1,500 |

- **The ratchet:** a file already over the hard cap may shrink or stay flat,
  never grow. This is how a legacy `app.ts` gets better instead of blocking
  every lap: extract one seam and leave it smaller.
- Functions: aim under ~60 lines; a 200-line request handler is a smell even
  when the file is under the cap. One handler = parse, authorize, call one
  use case, shape the response.
- Generated, vendored, minified, lock, migration, fixture and data files are
  exempt. Do not "fix" a generated file by hand; change its generator.
- The gate runs on the **diff**, not the whole repo. You are not expected to
  fix every pre-existing giant file in one lap — only to leave the files you
  touch no larger, and to put new behavior in the right module.

## Splitting a god file (the safe play)

1. **Map responsibilities.** List what the file actually does: routes,
   handlers, validation, queries, serialization, auth, formatting, background
   work. Group them by owner.
2. **Pick one seam.** The safest first extraction has a clear name, a small
   interface and few callers. Do not start with the most entangled one.
3. **Move code, do not rewrite it.** Preserve URLs, exports, registration
   order, guards, error messages and behavior. A refactor lap should be
   reviewable as a move, not a redesign.
4. **Leave the entrypoint a caller.** The original file imports/registers the
   new module. It must not keep a copy of the moved logic.
5. **Run the tests after each seam.** Keep the diff to one seam per lap.
   `git diff --stat` should show the god file shrinking and the new module
   arriving under the cap.
6. **Only then add the feature.** If the issue needs both, extract first in
   the same branch, then implement on the clean module.

If the file is over the cap and the issue is a feature, the structure-gate
finding is not a suggestion: the next attempt must leave the file at or below
its previous size. Extract the added behavior into a module; do not delete
tests or unrelated code to win the line count.

## Smells to name in a plan or review

- **God file:** hundreds of routes/handlers, or several domains in one file.
- **God function:** one handler doing auth, validation, three queries,
  business rules and response shaping.
- **Mixed layers:** SQL in a route, HTTP status codes in a repository, vendor
  SDK calls in a domain rule, React state in a formatter.
- **Copy-paste siblings:** the same validation/error/formatting block repeated
  across handlers. Name the shared module (only when the second caller is
  real).
- **Circular imports / dependency inversion:** a domain module importing the
  web framework or the entrypoint.
- **One-caller abstraction:** a new file or interface that exists only to
  wrap one call. Inline it.
- **Append-only growth:** a diff whose only shape is "+400 lines at the end of
  an already huge file."

## Stack recipes

These are starting points, not dogma. The repo's existing pattern wins when it
is already modular; when it is not, propose the seam.

**Fastify / Express / Node HTTP**
- `app.ts` — create the server, register plugins/routes, start it. Keep it
  under ~200 lines.
- `routes/<domain>.ts` — a plugin/router per domain; URL + method + guards.
- `handlers/<domain>.ts` or the same route module — parse/authorize/call.
- `services/<domain>.ts` — use cases and rules.
- `repositories/<domain>.ts` — SQL/ORM access.
- `schemas/` — request/response validation.

**React**
- `App.tsx` — shell, routing, providers. No feature logic.
- `features/<feature>/` — components, hooks, API calls, tests for one feature.
- `components/` — truly shared primitives only.
- `lib/` — transport/formatting helpers with no React imports.
- A 600-line component is a feature folder asking to be born.

**Python**
- `main.py` — app factory + router registration.
- `routers/<domain>.py` — `APIRouter` / Flask `Blueprint` per domain.
- `services/<domain>.py` — rules; `repositories/<domain>.py` — DB.
- `schemas/<domain>.py` — Pydantic/models; `deps.py` — shared dependencies.

**Go**
- `cmd/<app>/main.go` — wiring only.
- `internal/<domain>/` — handler, service, store in one package with a small
  exported interface. No `internal/everything` package.

**Games / engines (Godot, Unity, web)**
- Scenes/levels compose; entities/components own data and behavior; systems
  own cross-entity rules; UI is separate from simulation.
- One `Main.gd` / `GameManager.ts` with every feature is the same god file.

## Reviewing structure

When reviewing a diff, ask in this order:

1. Did the diff create a new module with one clear responsibility, or append
   to a bucket?
2. Is every new behavior in the module that owns it, with the entrypoint only
   composing?
3. Did a touched over-cap file grow? If yes, that is a HIGH finding and a
   reject.
4. Is there a seam that was skipped — a route handler holding SQL, a domain
   rule importing the framework?
5. Is the new structure earning its keep, or is it one-caller indirection?
   (That one is a MEDIUM, non-gating finding — the opposite failure.)

Inherited debt in untouched code is a DISCOVERY, not a finding against this
diff: do not reject a clean change because the file was already huge. The
ratchet only judges what this diff did to it.

## When the repo is already legacy

- Do not propose a big-bang rewrite. The factory delivers one issue at a time
  and the tests are the safety net.
- Extract one seam per refactor lap, keep behavior identical, and let the
  ratchet make the next lap easier.
- If a pre-existing giant file blocks the issue, plan the extraction as the
  first step of that issue (or a prerequisite issue), not as an out-of-scope
  note.
- If a file genuinely cannot be split (a generated protocol table, a vendored
  parser), say so, add it to `quality.exempt` with a reason, and move on.
