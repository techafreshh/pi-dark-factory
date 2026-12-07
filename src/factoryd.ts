/**
 * factoryd — the remote-control API over the foreman ops core.
 *
 * Bun-serve, zero deps. Reads are GET; every mutation is POST/PUT and gated
 * client-side by the dark-factory skill (laps and backlog slices spend real
 * tokens). `tick` is fired detached and returns immediately — the pidfile
 * arbitrates against the systemd timer's tick, so a manual or remote tick
 * can never double-run a lap.
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { readBases, readSharedBase } from "./sharedbase";
import { opsAcceptanceRun, opsBacklog, opsCleanup, opsDiscoveries, opsGetConfig, opsGetScenario, opsHostTools, opsLogs, opsModels, opsOnboard, opsPause, opsPrdSet, opsProveGates, opsScenarioLint, opsScenarioSet, opsScenarioTest, opsSecurityScan, opsSecretsGet, opsSecretsSet, opsStatus, opsUnblock, opsSetConfig, SAFE_SLUG } from "./ops";
import { listBaseBakeStatuses, readBaseBakeStatus, readRepoBakeStatus, spawnBaseBake, spawnRepoBake } from "./bakejobs";
import { repoLockHeld, RepoBusyError } from "./lock";
import { spawnRepoTick, startAllocator, startScheduler } from "./scheduler";
import { poolStatus } from "./allocator";
import { Ledger } from "./ledger";
import {
  newRenderState,
  newestSessionFileForSlug,
  readSessionTail,
  readSlice,
  renderSessionLine,
  renderSessionText,
} from "./sessionlog";

const VERSION = "0.1.0";

interface FactorydOpts {
  stateDir: string;
  port: number;
  key: string;
}

async function readJson(req: Request): Promise<any> {
  try {
    return await req.json();
  } catch {
    // a malformed body reads as {} so each route's own 422 names the shape it
    // wants. This matters most for /secrets: the body may carry credential
    // values, so no route may echo it back (not even in an error).
    return {};
  }
}

/** pool usage from the ledger; null on a state dir without one yet */
function readPools(stateDir: string) {
  if (!existsSync(join(stateDir, "factory.db"))) return null;
  let ledger: Ledger | null = null;
  try {
    ledger = new Ledger(join(stateDir, "factory.db"));
    return poolStatus(ledger);
  } catch {
    return null;
  } finally {
    ledger?.db.close();
  }
}

export function startFactoryd(opts: FactorydOpts) {
  return Bun.serve({
    port: opts.port,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      const respond = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data, null, 2), { status, headers: { "content-type": "application/json" } });
      const fail = (status: number, error: string) => respond({ error }, status);

      if (req.method === "GET" && path === "/health") {
        // web-grounding readiness rides the health answer so factory-remote
        // doctor can flag a missing TINYFISH_API_KEY without a shell on the box
        return respond({
          ok: true,
          service: "pi-dark-factory",
          version: VERSION,
          web_tools: {
            extension_on_host: existsSync(join(homedir(), ".pi", "agent", "extensions", "pdf-tinyfish.ts")),
            key_set: !!process.env.TINYFISH_API_KEY,
          },
          // parity with web_tools.key_set: doctor flags a half-provisioned
          // laptop-key rollout without shell access to the box
          laptop_key_set: !!process.env.DARK_FACTORY_LAPTOP_KEY,
          // docker-cloud readiness without a shell: the SDK needs a Docker ID
          // and a PAT with sandbox:use. No network call here — the doctor
          // probes the API, /health only reports the configuration.
          docker_cloud: {
            configured: !!process.env.DOCKER_ID && !!process.env.DOCKER_PAT,
            id_set: !!process.env.DOCKER_ID,
            pat_set: !!process.env.DOCKER_PAT,
          },
          // which snapshot `shared-base` resolves to right now — configs and
          // skills say the token and NEVER a version; this answer is the truth
          shared_base: readSharedBase(opts.stateDir),
          bases: readBases(opts.stateDir),
          // null = the systemd timer schedules ticks; a number = this daemon does
          scheduler_minutes: Number(process.env.PDF_SCHEDULER_MINUTES ?? 0) > 0 ? Number(process.env.PDF_SCHEDULER_MINUTES) : null,
          // machine-slot pools (src/allocator.ts): cap, granted, waiting, parked
          pools: readPools(opts.stateDir),
        });
      }

      // multi-key gate: the primary secret plus companion keys that carry the
      // same trust (the laptop client's DARK_FACTORY_LAPTOP_KEY — separately
      // revocable at the edge, but it must authorize the daemon too or it
      // would pass Caddy just to be 401'd here). Absent/empty env entries
      // drop out; the primary key is still required to exist.
      const acceptedKeys = [opts.key, process.env.DARK_FACTORY_LAPTOP_KEY].filter(
        (k): k is string => !!k
      );
      const key = req.headers.get("x-api-key");
      if (acceptedKeys.length === 0 || !key || !acceptedKeys.includes(key))
        return fail(401, "bad or missing X-Api-Key");
      // the slug becomes a path segment under state/repos (and the session
      // lookup's issues dir): decode it, then refuse anything that is not a
      // GitHub repo name — "..%2F..%2Fx" used to decode into a path that
      // read a config.json from outside state/repos
      const slugSeg = /^\/(?:repos|session)\/([^/]+)/.exec(path)?.[1];
      let slug = "";
      if (slugSeg !== undefined) {
        try {
          slug = decodeURIComponent(slugSeg);
        } catch {
          return fail(400, "bad repo slug: malformed percent-encoding");
        }
        if (!SAFE_SLUG.test(slug)) return fail(400, `bad repo slug ${JSON.stringify(slug.slice(0, 80))}: expected a GitHub repo name`);
      }
      const tickEnd = /^\/repos\/[^/]+\/(tick|backlog|unblock)$/.exec(path)?.[1];

      try {
        if (req.method === "GET" && path === "/status") {
          return respond(await opsStatus(opts.stateDir, url.searchParams.get("slug") ?? undefined));
        }
        if (req.method === "GET" && path === "/bases") {
          // per-platform base aliases + the latest bake job per platform
          return respond({ bases: readBases(opts.stateDir), jobs: listBaseBakeStatuses(opts.stateDir) });
        }
        if (req.method === "GET" && path === "/base/bakes") {
          return respond({ jobs: listBaseBakeStatuses(opts.stateDir) });
        }
        if (req.method === "GET" && /^\/base\/bake\/[^/]+$/.test(path)) {
          const platform = path.slice("/base/bake/".length);
          return respond({ status: readBaseBakeStatus(opts.stateDir, platform) });
        }
        if (req.method === "POST" && path === "/base/bake") {
          // long work: the child runs detached (src/bakejobs.ts); 202 = started,
          // 409 = one is live, 400 = validation
          const body = await readJson(req);
          if (typeof body.platform !== "string" || !body.platform || typeof body.name !== "string" || !body.name)
            return fail(422, "body must be {platform: 'instabox'|'boxd'|'daytona'|'e2b'|'docker-cloud', name: '<versioned>', seed?, seedKind?, alias?}");
          try {
            const r = spawnBaseBake(opts.stateDir, {
              platform: body.platform,
              name: body.name,
              seed: typeof body.seed === "string" ? body.seed : undefined,
              seedKind: typeof body.seedKind === "string" ? body.seedKind : undefined,
              alias: typeof body.alias === "string" ? body.alias : undefined,
            });
            return respond({ started: r.started, reason: r.reason, status: r.status }, r.started ? 202 : 409);
          } catch (e: any) {
            return fail(400, e.message ?? String(e));
          }
        }
        if (req.method === "GET" && path === "/logs") {
          return respond(
            opsLogs(opts.stateDir, {
              slug: url.searchParams.get("slug") ?? undefined,
              tail: Number(url.searchParams.get("tail") ?? 200),
            })
          );
        }
        if (req.method === "GET" && /^\/session\//.test(path)) {
          if (!slug) return fail(400, "usage: GET /session/<slug>[?issue=N&think=1&follow=1]");
          const sslug = slug;
          const issueParam = url.searchParams.get("issue");
          const file = newestSessionFileForSlug(opts.stateDir, sslug, issueParam ? Number(issueParam) : undefined);
          if (!file) return fail(404, `no session file for repo ${sslug} — has any lap run yet?`);
          const rOpts = { think: url.searchParams.get("think") === "1", color: false };
          const label = `== pi session — ${sslug}${issueParam ? ` issue ${issueParam}` : ""}\n== ${file}\n`;
          if (url.searchParams.get("follow") !== "1") {
            const body = label + "\n" + renderSessionText(readSessionTail(file, 8_000_000), rOpts, newRenderState());
            return new Response(body, { headers: { "content-type": "text/plain; charset=utf-8" } });
          }
          // follow: render the recent 64KB as context, then stream appends as
          // they land. Tool starts and tool results hit the session the
          // moment they happen; every turn adds a thinking marker with its
          // char count. Silence here means a stalled stage — go look.
          const enc = new TextEncoder();
          const st = newRenderState();
          const ctx = readSessionTail(file, 65_536);
          const startPos = Math.max(0, statSync(file).size - Buffer.byteLength(ctx));
          let pos = startPos;
          let buf = "";
          let iv: ReturnType<typeof setInterval> | null = null;
          let stopTimer: ReturnType<typeof setTimeout> | null = null;
          const stop = () => {
            if (iv) clearInterval(iv);
            if (stopTimer) clearTimeout(stopTimer);
            iv = stopTimer = null;
          };
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                enc.encode(
                  label +
                    "== recent context first, then following live — Ctrl-C to stop\n\n" +
                    renderSessionText(ctx, rOpts, st) +
                    "\n== ── live ──\n"
                )
              );
              let lastSent = Date.now();
              iv = setInterval(() => {
                try {
                  const size = statSync(file).size;
                  if (size > pos) {
                    buf += readSlice(file, pos, Math.min(size, pos + 8_000_000));
                    pos = size;
                    const lines = buf.split("\n");
                    buf = lines.pop() ?? "";
                    const out = renderSessionText(lines.join("\n") + "\n", rOpts, st);
                    if (out) {
                      controller.enqueue(enc.encode(out));
                      lastSent = Date.now();
                    }
                  } else if (Date.now() - lastSent > 5_000) {
                    // heartbeat bytes reset Bun.serve's connection idleTimeout
                    // (~10s default) — without these a quiet stream is killed
                    // mid-watch and the client sees a malformed chunked EOF
                    controller.enqueue(enc.encode("·\n"));
                    lastSent = Date.now();
                  }
                } catch {
                  // session file rotated between stages — keep polling
                }
              }, 2000);
              // hard cap so an abandoned tab can't pin a stream forever
              stopTimer = setTimeout(() => {
                stop();
                try { controller.close(); } catch {}
              }, 4 * 3_600_000);
            },
            cancel() {
              stop();
            },
          });
          return new Response(stream, {
            headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
          });
        }
        if (req.method === "GET" && tickEnd === undefined && path.endsWith("/config")) {
          return respond(opsGetConfig(opts.stateDir, slug));
        }
        if (req.method === "GET" && tickEnd === undefined && path.endsWith("/scenario")) {
          const kind = url.searchParams.get("kind") === "holdout" ? "holdout" : "runtime";
          return respond(opsGetScenario(opts.stateDir, slug, kind));
        }
        if (req.method === "POST" && tickEnd === undefined && path.endsWith("/bake")) {
          // per-repo golden snapshot, same detached-job model as /base/bake
          if (!slug) return fail(400, "usage: POST /repos/<slug>/bake");
          const body = await readJson(req);
          try {
            const r = spawnRepoBake(opts.stateDir, slug, {
              from: typeof body.from === "string" ? body.from : undefined,
              name: typeof body.name === "string" ? body.name : undefined,
            });
            return respond({ started: r.started, reason: r.reason, status: r.status }, r.started ? 202 : 409);
          } catch (e: any) {
            const msg = e.message ?? String(e);
            if (e instanceof RepoBusyError) return fail(409, msg);
            return fail(/not onboarded/i.test(msg) ? 404 : 400, msg);
          }
        }
        if (req.method === "GET" && tickEnd === undefined && path.endsWith("/bake")) {
          if (!slug) return fail(400, "usage: GET /repos/<slug>/bake");
          return respond({ status: readRepoBakeStatus(opts.stateDir, slug) });
        }
        if (req.method === "GET" && path === "/models") {
          // the LIVE provider roster (factory's ~/.pi/agent/models.json,
          // keys stripped) — model discovery for remote agents; the config
          // write path validates against this same file
          return respond(opsModels());
        }
        if (req.method === "POST" && path === "/repos") {
          return respond(await opsOnboard(opts.stateDir, String((await readJson(req)).repo ?? "")));
        }
        if (req.method === "POST" && tickEnd === undefined && path.endsWith("/scenario/test")) {
          // the verifier's test bench — executes the STORED scenario against a
          // branch without spending a lap (can run minutes: machine boot +
          // setup + probes; the client uses its slow timeout)
          const body = await readJson(req);
          const kind = body.kind === "holdout" ? "holdout" : "runtime";
          return respond(
            await opsScenarioTest(opts.stateDir, slug, kind, typeof body.branch === "string" && body.branch ? body.branch : undefined)
          );
        }
        if (req.method === "POST" && tickEnd === undefined && path.endsWith("/prove-gates")) {
          // the yardstick audit — plants every probe against a product-shaped
          // stub and requires the gates to trip (runs the scenario harness;
          // can run a minute per scenario; client uses its slow timeout)
          return respond(await opsProveGates(opts.stateDir, slug));
        }
        if (req.method === "POST" && tickEnd === undefined && path.endsWith("/discoveries")) {
          // harvested reviewer observations: preview lists, --file creates
          // deduped GitHub issues (preview default — nothing files without it)
          const body = await readJson(req);
          return respond(await opsDiscoveries(opts.stateDir, slug, body?.file === true));
        }
        if (req.method === "POST" && tickEnd === undefined && path.endsWith("/prd")) {
          // store/replace the PRD text without slicing (docs/acceptance.md) —
          // the delivery contract the drain-time acceptance walks judge
          const body = await readJson(req);
          if (typeof body.prd_text !== "string" || !body.prd_text.trim()) {
            return fail(422, "body must be {prd_text} — the client reads the PRD from the product repo and ships its text");
          }
          return respond(opsPrdSet(opts.stateDir, slug, body.prd_text));
        }
        if (req.method === "POST" && tickEnd === undefined && path.endsWith("/acceptance/run")) {
          // the drain-time PRD acceptance walk on demand — runs an agent stage
          // (minutes; the client uses its slow timeout; bypasses the daily cap)
          const body = await readJson(req);
          return respond(await opsAcceptanceRun(opts.stateDir, slug, { force: body?.force !== false }));
        }
        if (req.method === "POST" && tickEnd === undefined && path.endsWith("/security/scan")) {
          // the penthera scan against merged main on demand (minutes)
          return respond(await opsSecurityScan(opts.stateDir, slug));
        }
        if (req.method === "POST" && path === "/host-tools") {
          // host-side browser/scanner toolchain install+verify (can run long:
          // apt + browser downloads; the client uses its extra-long timeout)
          return respond(await opsHostTools(opts.stateDir));
        }
        if (req.method === "GET" && tickEnd === undefined && path.endsWith("/secrets")) {
          // names + set/missing only — values NEVER leave through a read
          return respond(opsSecretsGet(opts.stateDir, slug));
        }
        if (req.method === "POST" && tickEnd === undefined && path.endsWith("/secrets")) {
          // replace state/repos/<slug>/secrets.env from uploaded env-file
          // text (the client reads a local file, so values never ride an
          // agent transcript or a shell history)
          const body = await readJson(req);
          if (typeof body.content !== "string")
            return fail(422, "body must be {content: '<env file text>'} — the client reads the local secrets file and ships its text");
          // a rejected env file is the CLIENT's error (422), an unknown repo
          // is a 404 — never a 500 that reads as a server fault
          try {
            return respond(opsSecretsSet(opts.stateDir, slug, body.content));
          } catch (e: any) {
            const msg = e.message ?? String(e);
            return fail(/not onboarded/i.test(msg) ? 404 : 422, msg);
          }
        }
        if (req.method === "POST" && tickEnd === undefined && path.endsWith("/config")) {
          return respond(await opsSetConfig(opts.stateDir, slug, await readJson(req)));
        }
        if (req.method === "PUT" && tickEnd === undefined && path.endsWith("/scenario")) {
          const body = await readJson(req);
          const kind = body.kind === "holdout" ? "holdout" : "runtime";
          if (typeof body.content !== "string" || !body.content.trim()) {
            return fail(422, "body must be {kind: 'runtime'|'holdout', content: '<json string>', lint?}");
          }
          if (body.lint === true) {
            return respond(opsScenarioLint(opts.stateDir, slug, kind, body.content));
          }
          return respond(await Promise.resolve(opsScenarioSet(opts.stateDir, slug, kind, body.content)));
        }
        if (req.method === "POST" && tickEnd === "backlog") {
          const body = await readJson(req);
          if (typeof body.prd_text !== "string" || !body.prd_text.trim()) {
            return fail(422, "body must be {prd_text, dry_run?, max?} — the client reads the PRD from the product repo and ships its text");
          }
          return respond(
            await opsBacklog(opts.stateDir, slug, body.prd_text, {
              dryRun: body.dry_run !== false,
              max: Number(body.max ?? 40),
            })
          );
        }
        if (req.method === "POST" && tickEnd === "tick") {
          // a tick is its own `foreman tick --repo` process (src/scheduler.ts):
          // fresh code from disk every time, and a daemon restart no longer
          // takes the lap down with it. The child takes the repo lock itself;
          // a lock already held answers 409 now, so the reply stays honest
          // (a slug-scoped tick only waits on its OWN repo's lock)
          if (repoLockHeld(opts.stateDir, slug)) {
            return respond({ queued: false, skipped: `a tick for ${slug} is already live (per-repo pidfile)`, hint: "retry when the running tick settles — logs --tail shows the live activity" }, 409);
          }
          spawnRepoTick(opts.stateDir, slug);
          return respond({ queued: true, slug, note: "lap dispatched — watch GET /status (per-repo pidfile arbitrates with the systemd timer)" });
        }
        if (req.method === "POST" && tickEnd === undefined && path.endsWith("/pause")) {
          return respond(opsPause(opts.stateDir, slug, true));
        }
        if (req.method === "POST" && tickEnd === undefined && path.endsWith("/unpause")) {
          return respond(opsPause(opts.stateDir, slug, false));
        }
        if (req.method === "POST" && tickEnd === "unblock") {
          const body = await readJson(req);
          const issue = Number(body.issue);
          if (!Number.isFinite(issue)) return fail(422, "body must be {issue: <number>, prune?, force?}");
          const r = await opsUnblock(opts.stateDir, slug, issue, body.prune === true, body.force === true);
          return respond(r, r.refused ? 409 : 200);
        }
        if (req.method === "POST" && path === "/cleanup") {
          return respond({ log: await opsCleanup(opts.stateDir) });
        }
        return fail(404, `no route ${req.method} ${path}`);
      } catch (e: any) {
        const msg = e.message ?? String(e);
        // a long verb refused because a live tick holds the repo lock is a
        // CONFLICT (409), not a server fault — the agent should wait for the
        // tick to settle, never report "HTTP 500" as a factory problem
        if (e instanceof RepoBusyError) return fail(409, msg);
        // an unknown-slug read/write is a 404, not a 500 — "config show"
        // once answered "HTTP 500: repo show is not onboarded" and read as
        // a server fault (tic-tac-toe postmortem 2026-10-25, P1-15c)
        if (/not onboarded|no (runtime|holdout) scenario/i.test(msg)) return fail(404, msg);
        // config/scenario VALIDATION rejections are client errors (422),
        // never server faults — same postmortem's "read as a server fault"
        if (
          /config patch rejected|bad repo name|outside the allowlist|must be an object|must set both provider and model|must be the bare model id|fallback (entries )?must be|is not a supported level|is not in the factory's models|rejected (runtime|holdout)\.json|^probe [^\s:]+:/i.test(
            msg
          )
        )
          return fail(422, msg);
        return fail(500, msg);
      }
    },
  });
}

if (import.meta.main) {
  const key = process.env.FACTORY_API_KEY;
  if (!key) {
    console.error("FACTORY_API_KEY is not set — refusing to start (this is the internet-facing gate)");
    process.exit(1);
  }
  const stateDir = process.env.PI_FACTORY_STATE ?? "./state";
  const port = Number(process.env.FACTORYD_PORT ?? 8077);
  startFactoryd({ stateDir, port, key });
  console.log(`factoryd v${VERSION} listening on :${port} (state: ${stateDir})`);
  // opt-in scheduler: with PDF_SCHEDULER_MINUTES=15 the daemon replaces the
  // systemd timer, starting one tick process per idle repo on the quarter
  // hour (disable pi-factory.timer when this is on; docs/operations.md)
  const every = Number(process.env.PDF_SCHEDULER_MINUTES ?? 0);
  if (Number.isFinite(every) && every > 0) {
    const cap = Number(process.env.PI_FACTORY_CONCURRENCY ?? 0);
    // PDF_TICK_ON_START=1 adds a pass shortly after boot (a laptop that slept
    // through the quarter hours); off by default so a VPS daemon restart does
    // not start extra laps
    const runOnStart = process.env.PDF_TICK_ON_START === "1";
    startScheduler(stateDir, every * 60_000, Number.isFinite(cap) ? cap : 0, { runOnStart });
    console.log(
      `scheduler on: a tick process per idle repo every ${every} min${cap > 0 ? `, at most ${cap} at once` : ""}${runOnStart ? ", plus a startup pass" : ""}`
    );
    // the slot allocator's own heartbeat: sweep dead lease holders and grant
    // waiting requests every 15 s (waiting laps also decide on their polls,
    // so a daemon restart never stalls one)
    startAllocator(stateDir, 15_000);
  }
}
