# The scenario & probe contract

Acceptance lives OUTSIDE the product repo and runs black-box against the real service.

## Scenario & probe contract

`runtime.json` / `holdout.json`: `setup`, `start` (**foreground** server command — the harness
backgrounds it and always kills its process group), `readiness_path`, `teardown`, `probes[]`.
Every command gets `PORT` env. Probes are shell commands judged by `expect` tokens
(space-separated, values must be space-free):

```
status:200                 last stdout line equals 200 (use curl -s -o /dev/null -w '%{http_code}')
json:data[0].name=ok       walk stdout as JSON; lenient value comparison (true/3/"ok")
body_contains:text         stdout includes text
body_matches:^[0-9]{3}$    regex against stdout
exit:3                     exit code (implicit exit:0 unless overridden)
max_ms:3000                probe timeout for the runner
```

Unknown tokens fail closed. A busy port (any listener, factory or not) fails the scenario before
anything runs. Ports are reserved per-config at onboard time (config inventory + live probe).
The same contract runs in every mode: host and compose execute it on the VPS (container mode
inside the worker, ports published on `127.0.0.1`); the machine modes (instabox, boxd, daytona, e2b, instavm, docker-cloud) run every
step (setup, start, readiness, probes, teardown) inside the machine over its exec channel,
against the machine's own `127.0.0.1`. The scenario files stay in factory state either way;
only their commands travel to the machine, per run.

**Per-repo secrets reach scenario code.** A repo's own product credentials
(`state/repos/<slug>/secrets.env`, `src/secrets.ts`) are exported into setup, start,
probes and teardown in every mode — the product usually cannot boot without its keys.
They come from that file, never from the factory's service env, and only for this repo.
Because probe stdout is receipted into laps.log, a probe must never echo a secret: assert
on *behavior* (`status:200`, `json:ok=true`), never `body_contains:<the key>`.

## The test bench (`scenario --test`)

`dark-factory scenario SLUG runtime|holdout --test [--branch B]` runs the stored scenario
without spending a lap. It takes the repo lock (a live tick answers HTTP 409) because it
shares the source checkout, the reserved ports and, for instabox, the
`pdf-<slug>-scen-test` machine. Instabox repos test in a throwaway machine; every other
mode — host, compose and the other machine modes — runs the product in a temporary
worktree on the VPS. The CLI prints the mode and a `note:` when a machine-mode repo fell
back to that worktree.
