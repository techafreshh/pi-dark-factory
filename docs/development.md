# Development — tests and the boundary rule

`bun install && bun test` covers parsers, ledger, probes, the spawner (fake pi binary), the scenario harness (real python3 server), the instabox client (fake API), machine stages through a fake ssh gateway, the boxd lane through a stubbed SDK client, the daytona and e2b lanes through stubbed SDK seams, the instavm lane through a stubbed raw-REST client, the docker-cloud lane through a stubbed SDK client, full tick integration, the structure gate (pure policy + real-git created/modified/deleted/renamed/binary cases), the UI quality layer (skill injection/selection, deterministic UI/Tailwind/ledger/DESIGN.md/@ui-sdk gate, the onboarding `design` drafter/lint, the AGENTS.md onboarding validator/injection, visual screenshot gate with a fake agent-browser and VISUAL review enforcement), and the acceptance loops (the penthera/e2e parsers against REAL captured tool reports, the drain-time PRD walk end-to-end over a fake machine, the daily cap, the janitor's acceptance-machine guard), and the evidence pipeline (artifact frame parsing, the agent-browser tour with a fake binary, traversal-safe path handling, signing/publishing and retention).

## Development

```
bun install
bun run check     # tsc --noEmit (0 errors expected) + bun test
bun test          # lenient parsers, ledger, probes, spawner (fake pi binary),
                  # scenario harness (real python3 server), instabox client (fake API),
                  # machine stages through a fake ssh gateway (real git), full machine-mode lap,
                  # boxd exec wrapper + lap machine (stubbed SDK client),
                  # tick integration (real git, fake gh), parallel dispatcher,
                  # per-repo tick scheduler (real child process),
                  # TinyFish web-tools client (stubbed API) + stage-tool wiring,
                  # env allowlist, revive fuses, dashboard API, state backups
```

Bun runs TypeScript without checking it, so `bun run check` is the type gate: TypeScript is a
pinned dev dependency, and `tsconfig.json` covers `src/`, `test/`, `bin/`, `pi-extensions/`
and the declaration shims in `types/` (pi's extension API).

**Keep the checkout path containing `pi-dark-factory`.** `src/lock.ts` recognizes factory
processes by their cwd, so running the suite from a worktree like `/tmp/pr-29` fails ~22
tests that depend on the lock/pidfile identification. Use a path such as
`/tmp/pi-dark-factory-pr-29` for review worktrees.
The tree type-checks with zero errors; keep it there. A versioned pre-push hook runs the same
check; enable it once per clone with `git config core.hooksPath .githooks`. The first pass
to zero (2026-11-09) found three live bugs: the key router called `.delete()` on a plain
object (swallowed by a catch), the skills tarball passed `timeoutMs` to `execFileSync` (its
option is `timeout`, so it never timed out), and `scenario --test` crashed with a bare
TypeError on a repo with no scenario of that kind.

### The Docker files

`test/docker.test.ts` pins the invariants of `docker/` that would fail silently: the code path
keeps `pi-dark-factory` in it (`src/lock.ts` matches the cwd), every published port is bound to
`127.0.0.1`, `.env` stays out of the image and out of git, `.env.example` holds no secret, and
the entrypoint never traces. It reads text only. To smoke the stack for real, copy
`docker/.env.example` to `docker/.env`, set `FACTORY_API_KEY` and a throwaway `GH_TOKEN`
(and `FACTORYD_HOST_PORT` / `DASHBOARD_HOST_PORT` if 8077 or 8787 is taken), then
`docker compose up -d --build`, check `/health` and `laps.log`, and `docker compose down -v`.

### Boundary tests use recorded real shapes, never invented ones

Every stub/fake of an external system (gh, the InstaBox API, pi output, ssh gateways) must be
built from **captured real output**, not from what the TypeScript type suggests. Bun does not
typecheck, so a stub that satisfies the interface but lies about the wire shape ships silently
and only fails in production. Incidents that make the rule:

- `fileDiscoveries` called `gh.issueListOpen`, which no `GhApi` implementation had — the verb
  500ed on every use (stub-only methods survive because bun never checks).
- `gh --json labels` returns label **objects** (`[{name, id, color}]`), `IssueLite` promised
  `string[]` — every string comparison (skip_labels, needs-info, discovery prioritization)
  silently never matched; FakeGh's strings made the tests green (2026-11-01, sigkill + jetpack
  claimed in number order despite the promotion).
- the InstaBox create-machine field is `templateId`; the client shipped `template` and every
  boot path 400ed (found live during a bake).

Practice: when touching a boundary, paste the actual CLI/HTTP response into the test (see
`test/gh.test.ts` for the label-object shape) or run the real binary in the harness (real git,
real python3). When a production failure contradicts a stub, the recorded shape gets fixed
FIRST — the stub was the lie.

Runtime dependencies: `@boxd-sh/sdk` (boxd machine lifecycle), `@daytona/sdk` (daytona
lanes), `e2b` (e2b lanes) and `@docker/sandboxes` (docker-cloud lanes) — `src/tick.ts`
imports the drivers statically, so every factory process needs them installed: a deploy
that changes `package.json` runs `bun install`. The instavm lane is raw REST over fetch
(no SDK). Everything else is
`bun:sqlite` and the Bun standard library. The only subprocesses the factory expects on its host: `git`, `gh`, `ssh` (instabox mode), optional
`docker` (compose mode), and `pi` itself. Web grounding uses the TinyFish HTTP APIs from
the bundled pi extension (network calls from stage agents only).
