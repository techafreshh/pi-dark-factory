import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { agentEnv } from "./agentenv";
import { sh } from "./sh";
import { escapeSh, type ShRes } from "./machine";
import { renderSecretExports } from "./secrets";

export interface Probe {
  id: string;
  description: string;
  command: string;
  expect: string;
  timeout_ms?: number;
}

export interface ScenarioSpec {
  name: string;
  /** resolved number, or "first"/"second" — resolveScenarioPort pins it from
   *  the repo config's reserved pair, which is the single source of truth */
  port: number | "first" | "second";
  setup?: string;
  /** foreground server command — the harness backgrounds it and kills it on teardown */
  start: string;
  readiness_path?: string;
  teardown?: string;
  probes: Probe[];
}

export interface ProbeResult {
  id: string;
  description: string;
  pass: boolean;
  detail: string;
  /** failed probes only — the reproduction facts the repair round needs:
   *  exactly what was sent and (capped) what came back, so the implementing
   *  agent doesn't guess at the failing input from a probe name */
  command?: string;
  body?: string;
}

export interface ScenarioResult {
  name: string;
  pass: boolean;
  results: ProbeResult[];
  error?: string;
}

/**
 * Anything listening on the port — another lap's server, or a stray process
 * unrelated to the factory — makes the scenario unsafe to run. A connect
 * probe (bash /dev/tcp) catches both; a bind test alone would too, but
 * this needs no privileges and no extra tools.
 */
export async function portBusy(port: number): Promise<boolean> {
  const res = await sh(["bash", "-c", `exec 3<>/dev/tcp/127.0.0.1/${port}`], { timeoutMs: 3000 });
  return res.code === 0;
}

function walkJson(obj: any, path: string): any {
  let cur = obj;
  for (const seg of path.split(".").filter(Boolean)) {
    const m = seg.match(/^(\w+)(?:\[(\d+)\])?$/);
    if (!m) throw new Error(`bad json path segment "${seg}"`);
    if (m[1]) cur = cur?.[m[1]];
    if (m[2] !== undefined) cur = cur?.[Number(m[2])];
  }
  return cur;
}

function lenientValue(raw: string): any {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * Expect tokens, space-separated, e.g.:
 *   "status:200 json:status=ok body_contains:welcome exit:0 max_ms:3000"
 * exit:0 is implicit unless another exit: token is present.
 * max_ms is documentation for the runner (the caller parses it for the
 * probe timeout); it evaluates to pass here.
 */
export function evalExpects(stdout: string, exitCode: number, expect: string): { pass: boolean; failed?: string } {
  const tokens = expect.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) tokens.push("exit:0");
  const hasExit = tokens.some((t) => t.startsWith("exit:"));
  if (!hasExit) tokens.push("exit:0");
  for (const token of tokens) {
    const kind = token.slice(0, token.indexOf(":"));
    const val = token.slice(token.indexOf(":") + 1);
    let ok: boolean;
    let why = token;
    switch (kind) {
      case "status": {
        const last = stdout.trim().split("\n").filter(Boolean).pop() ?? "";
        ok = last === val;
        why = `status: got "${last.slice(0, 40)}", want "${val}"`;
        break;
      }
      case "status_in": {
        // "200 or 404, never 5xx" — the traversal-style probe an exact
        // status: pin couldn't express, so authors weakened their probes
        // (magpie postmortem 2026-10-25, incident 11)
        const last = stdout.trim().split("\n").filter(Boolean).pop() ?? "";
        const want = val.split(",").map((s) => s.trim()).filter(Boolean);
        ok = want.includes(last);
        why = `status_in: got "${last.slice(0, 40)}", want one of ${want.join("|")}`;
        break;
      }
      case "json": {
        const eq = val.indexOf("=");
        if (eq < 0) return { pass: false, failed: `bad json token "${token}" (want json:path=value)` };
        let parsed: any;
        try {
          parsed = JSON.parse(stdout);
        } catch {
          return { pass: false, failed: `json: stdout is not valid JSON` };
        }
        let got: any;
        try {
          got = walkJson(parsed, val.slice(0, eq));
        } catch (e: any) {
          return { pass: false, failed: `json: ${e.message}` };
        }
        ok = JSON.stringify(got) === JSON.stringify(lenientValue(val.slice(eq + 1)));
        why = `json:${val.slice(0, eq)}: got ${JSON.stringify(got)?.slice(0, 60)}`;
        break;
      }
      case "body_contains":
        ok = stdout.includes(val);
        why = `body_contains: not found`;
        break;
      case "body_matches":
        try {
          ok = new RegExp(val).test(stdout);
        } catch {
          return { pass: false, failed: `body_matches: invalid regex /${val}/` };
        }
        why = `body_matches: no match`;
        break;
      case "exit":
        ok = exitCode === Number(val);
        why = `exit: got ${exitCode}, want ${val}`;
        break;
      case "max_ms":
        ok = true; // enforced by the runner's timeout
        break;
      default:
        return { pass: false, failed: `unknown expect token "${token}"` };
    }
    if (!ok) return { pass: false, failed: `${token} → ${why}` };
  }
  return { pass: true };
}

export function parseMaxMs(expect: string): number | null {
  const m = expect.trim().split(/\s+/).find((t) => t.startsWith("max_ms:"));
  return m ? Number(m.slice("max_ms:".length)) : null;
}

/** Pin an abstract "first"/"second" port to the repo's reserved pair —
 *  keeping config.json the single place a project's scenario ports exist. */
export function resolveScenarioPort(spec: ScenarioSpec, reserved: number[]): number {
  if (typeof spec.port === "number") return spec.port;
  const idx = spec.port === "first" ? 0 : spec.port === "second" ? 1 : -1;
  const port = idx >= 0 ? reserved[idx] : undefined;
  if (!port) throw new Error(`scenario ${spec.name}: "${spec.port}" has no ${spec.port} port in config scenario.ports`);
  return port;
}

export function loadScenario(path: string): ScenarioSpec {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  const spec: ScenarioSpec = {
    name: raw.name ?? "scenario",
    port: raw.port,
    setup: raw.setup || undefined,
    start: raw.start,
    readiness_path: raw.readiness_path ?? "/",
    teardown: raw.teardown || undefined,
    probes: Array.isArray(raw.probes) ? raw.probes : [],
  };
  if (!("first" === spec.port || "second" === spec.port) && (!Number.isInteger(spec.port) || spec.port <= 0))
    throw new Error(`${path}: "port" must be a positive integer or "first"/"second"`);
  if (!spec.start || typeof spec.start !== "string") throw new Error(`${path}: "start" must be a non-empty string`);
  if (spec.probes.length === 0) throw new Error(`${path}: "probes" must be a non-empty array`);
  const ids = new Set<string>();
  for (const p of spec.probes) {
    if (!p.id || ids.has(p.id)) throw new Error(`${path}: probes need unique non-empty "id"s`);
    if (!p.command) throw new Error(`${path}: probe "${p.id}" needs a non-empty "command"`);
    if (!p.expect) throw new Error(`${path}: probe "${p.id}" needs an "expect"`);
  }
  return spec;
}

async function ready(port: number, path: string, seconds: number): Promise<boolean> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const res = await sh(
      [
        "bash", "-c",
        `curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:${port}${path}`,
      ],
      { timeoutMs: 4000 }
    );
    // a real HTTP answer means listening; curl's "000" means no answer at all
    if (/^[1-5]\d{2}$/.test(res.stdout.trim())) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/**
 * Black-box verification harness. The scenario file lives OUTSIDE the
 * project repo by contract, so the implementing agent can never tune code
 * against its own acceptance. `start` runs in the foreground of a child
 * process; the harness owns its life and kills it no matter what (host mode:
 * process group; container mode: the wrapper's cleanup, e.g. docker rm -f).
 * Probes always run host-side, black-box, against published ports.
 */
export async function runScenario(
  spec: ScenarioSpec,
  scratchDir: string,
  opts: {
    readinessSeconds: number;
    defaultProbeMs: number;
    /** the lap's product worktree, exported to setup/start/teardown as $WORKTREE
     *  so a scenario can copy its build artifact into the empty scratch dir */
    worktree?: string;
    /** container mode: prefix for setup/start/teardown + authoritative cleanup
     *  (its result is ignored; callers hand in sh(), which resolves an ShRes) */
    wrap?: { argvPrefix: string[]; cleanup: () => unknown };
    /** docker name prefix for this repo's stage containers — swept before the
     *  scenario starts so a container leaked by a killed lap (which holds the
     *  published scenario port) cannot pre-fail every attempt */
    preClean?: string;
    /** the repo's env.pass_env: forwarded on top of the agentEnv allowlist —
     *  setup and start run agent-written product code on the VPS */
    passEnv?: string[];
    /** the repo's own product secrets (state/repos/<slug>/secrets.env):
     *  setup/start/probes/teardown are product code, so they get the same
     *  credentials the agent stages get — from the file, never the host env */
    secrets?: Record<string, string>;
    /** Instead of the scenario's probes: what to do while the product is up.
     *  The probes are one implementation of this window (the default); the
     *  acceptance runs (docs/acceptance.md) put the e2e suite or the PRD-walk
     *  agent stage here instead. Return null for green, or the failure line.
     *  The default probe path is byte-identical when this is unset. */
    onReady?: (ctx: { port: number; scratchDir: string; env: Record<string, string> }) => Promise<string | null>;
    /** Runs AFTER the probe loop, in the SAME product-up window (teardown
     *  still covers it) — the verify gate chains the e2e suite onto the
     *  runtime scenario's window so the product starts once per lap, not
     *  once per gate. `probesPassed` lets the caller fail fast. The probe
     *  path is byte-identical when this is unset. */
    afterProbes?: (ctx: { port: number; scratchDir: string; env: Record<string, string>; probesPassed: boolean }) => Promise<void>;
  }
): Promise<ScenarioResult> {
  const mkResults = (pass: boolean, error: string): ScenarioResult => ({
    name: spec.name,
    pass,
    results: spec.probes.map((p) => ({ id: p.id, description: p.description, pass: false, detail: "not run" })),
    error,
  });
  // callers pin "first"/"second" with resolveScenarioPort before calling;
  // an unpinned port must fail the scenario, not reach a shell as a word
  if (typeof spec.port !== "number") {
    return mkResults(false, `scenario port "${spec.port}" was never resolved to a number (resolveScenarioPort)`);
  }
  const port = spec.port;

  // a container-mode port check still makes sense: another lap or a stray
  // host process on the published port breaks deterministic verification
  if (opts.preClean) {
    // reclaim this repo's leaked stage containers before anything else
    await sh(["bash", "-c",
      `docker run --rm -v /home/factory/.pi:/fix alpine chown -R 1001:1001 /fix 2>/dev/null || true; ` +
      `docker ps -aq --filter name=${opts.preClean} | xargs -r docker rm -f`], { timeoutMs: 30000 });
  }
  if (await portBusy(port)) {
    // the port pair belongs to this repo's reservation, so a listener here
    // is a stray from an earlier attempt (a crashed server can escape the
    // process-group kill) — reclaim it before failing the scenario
    await sh(["bash", "-c", `fuser -k -n tcp ${port} 2>/dev/null || true`], { timeoutMs: 10000 });
    await new Promise((r) => setTimeout(r, 1500));
    if (await portBusy(port)) {
      return mkResults(false, `port ${port} is still busy (a non-factory process is listening on it)`);
    }
  }

  rmSync(scratchDir, { recursive: true, force: true });
  mkdirSync(scratchDir, { recursive: true });
  // product code runs under this env: an allowlist (agentEnv), never the
  // factory's own service env with its API keys
  const env = {
    ...agentEnv(opts.passEnv, process.env, { secrets: opts.secrets }),
    PORT: String(port),
    ...(opts.worktree ? { WORKTREE: opts.worktree } : {}),
  };
  const raw = (cmd: string) => (opts.wrap ? [...opts.wrap.argvPrefix, "bash", "-c", cmd] : ["bash", "-c", cmd]);

  if (spec.setup) {
    const res = await sh(raw(spec.setup), { cwd: scratchDir, env, inheritEnv: false, timeoutMs: 600000, killGroup: !opts.wrap });
    if (res.code !== 0) {
      return mkResults(false, `setup failed (exit ${res.code}): ${res.stderr.trim().slice(0, 300)}`);
    }
  }

  // foreground server under its own session (host) or named container (wrap)
  const full = opts.wrap ? raw(spec.start) : ["setsid", "bash", "-c", spec.start];
  const server = Bun.spawn(full, {
    cwd: scratchDir,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const logSink = Bun.file(join(scratchDir, "server.log")).writer();
  const pump = (async () => {
    const dec = new TextDecoder();
    try {
      for await (const chunk of server.stdout) logSink.write(dec.decode(chunk, { stream: true }));
      for await (const chunk of server.stderr) logSink.write(dec.decode(chunk, { stream: true }));
    } catch {}
  })();

  try {
    if (!(await ready(port, spec.readiness_path ?? "/", opts.readinessSeconds))) {
      return mkResults(false, `server never became ready within ${opts.readinessSeconds}s (see server.log)`);
    }
    if (opts.onReady) {
      const err = await opts.onReady({ port, scratchDir, env });
      return err ? mkResults(false, err) : { name: spec.name, pass: true, results: [] };
    }
    const results: ProbeResult[] = [];
    let pass = true;
    for (const probe of spec.probes) {
      const timeoutMs = probe.timeout_ms ?? parseMaxMs(probe.expect) ?? opts.defaultProbeMs;
      const res = await sh(["bash", "-c", probe.command], {
        cwd: scratchDir,
        env,
        inheritEnv: false,
        timeoutMs,
        killGroup: true,
      });
      const verdict = res.timedOut
        ? { pass: false, failed: `timed out after ${timeoutMs}ms` }
        : evalExpects(res.stdout, res.code, probe.expect);
      if (!verdict.pass) {
        pass = false;
        results.push({
          id: probe.id,
          description: probe.description,
          pass: false,
          detail: verdict.failed ?? "failed",
          command: probe.command.length > 240 ? probe.command.slice(0, 240) + " …" : probe.command,
          body: res.stdout.length > 800 ? res.stdout.slice(0, 800) + ` …(+${res.stdout.length} bytes total)` : res.stdout,
        });
      } else {
        results.push({ id: probe.id, description: probe.description, pass: true, detail: "ok" });
      }
    }
    if (opts.afterProbes) {
      await opts.afterProbes({ port, scratchDir, env, probesPassed: pass });
    }
    return { name: spec.name, pass, results };
  } finally {
    // authoritative teardown: kill the server first (process group in host
    // mode, docker client + rm -f in container mode), then run the
    // scenario's own teardown (best-effort) — cancellation never skips it
    try {
      process.kill(-server.pid, "SIGKILL");
    } catch {
      try {
        server.kill();
      } catch {}
    }
    await Promise.race([server.exited, new Promise((r) => setTimeout(r, 5000))]).catch(() => {});
    await pump.catch(() => {});
    try { logSink.end(); } catch {} // FileSink.end() is sync in Bun
    if (opts.wrap) {
      await Promise.resolve(opts.wrap.cleanup()).catch(() => {});
    }
    if (spec.teardown) {
      await sh(raw(spec.teardown), { cwd: scratchDir, env, inheritEnv: false, timeoutMs: 60000, killGroup: !opts.wrap });
    }
  }
}

/**
 * Anything that can run a script inside a machine + the in-machine repo path.
 * instabox machines provide ssh-transport bash (machineBash over the gateway);
 * boxd machines provide the hardened exec wrapper — the scenario judges both
 * identically: commands run verbatim in the box, against its own loopback.
 */
export interface MachineScenarioTarget {
  bash(script: string, timeoutMs?: number): Promise<ShRes>;
  repoDir: string;
}

const b64s = (s: string) => Buffer.from(s, "utf8").toString("base64");

/**
 * Machine-mode scenario (instabox, boxd, daytona, e2b, instavm, docker-cloud): setup, the
 * foreground `start` server, readiness, probes and teardown ALL run inside
 * the machine over its exec/bash channel, against the machine's own
 * 127.0.0.1 — that is where the product and its dependencies live, and no
 * port is forwarded (see the bi-ai-ui note below). The server runs as a
 * session leader whose whole process group is killed on teardown.
 */
export async function runScenarioInMachine(
  spec: ScenarioSpec,
  target: MachineScenarioTarget,
  opts: {
    readinessSeconds: number;
    defaultProbeMs: number;
    key: string;
    reservedPorts: number[];
    /** same seam as runScenario's onReady: replace the probes with whatever
     *  should happen while the in-box server is up (the acceptance runs put
     *  the e2e suite or the PRD-walk agent stage here). Null = green. */
    onReady?: (ctx: { port: number; repoDir: string }) => Promise<string | null>;
    /** same chain as runScenario's afterProbes: runs after the probe loop in
     *  the same in-box window (the verify gate chains the e2e suite onto the
     *  runtime scenario so the box starts the product once per lap). */
    afterProbes?: (ctx: { port: number; repoDir: string; probesPassed: boolean }) => Promise<void>;
    /** the repo's own product secrets: every in-box command (setup, start,
     *  readiness context, probes, teardown) runs with these exported — a
     *  product whose server needs its own API key can boot in the box. The
     *  values come from state/repos/<slug>/secrets.env, never the host env. */
    secrets?: Record<string, string>;
  }
): Promise<ScenarioResult> {
  const mkResults = (pass: boolean, error: string): ScenarioResult => ({
    name: spec.name,
    pass,
    results: spec.probes.map((p) => ({ id: p.id, description: p.description, pass: false, detail: "not run" })),
    error,
  });

  // NO host-side port and NO ssh -L forward: through the InstaBox gateway,
  // the exec channel reliably reaches the machine (setup, start, log tails
  // all work) while -L forwarded channels black-holed or misrouted —
  // bi-ai-ui 2026-10-25/26: readiness polls starved against a demonstrably
  // healthy in-box server (reqs=0 for the whole window) and probes sometimes
  // landed on a foreign catch-all. So setup, readiness, probes, and teardown
  // ALL run in the box over the exec channel, against the machine's own
  // 127.0.0.1:$PORT. The black-box contract is unchanged: the scenario's
  // commands and expectations execute verbatim, and the product never sees
  // them — only the transport moved.
  const port = resolveScenarioPort(spec, opts.reservedPorts);
  const key = opts.key.replace(/[^a-z0-9-]/gi, "");
  const pidFile = `/tmp/pdf-scen-${key}.pid`;
  const dirFile = `/tmp/pdf-scen-${key}.dir`;
  // the repo's product credentials ride every in-box command via the same
  // prefix (before this, in-box scenarios had NO env channel at all — the
  // product could not see its own keys)
  const secretExports = renderSecretExports(opts.secrets ?? {}, escapeSh);
  const goto =
    `cd ${escapeSh(target.repoDir)} || exit 95\nexport PORT=${port}\nexport WORKTREE=${escapeSh(target.repoDir)}\n` +
    (secretExports ? secretExports + "\n" : "");
  const runIn = (cmd: string, timeoutMs = 600000) => target.bash(goto + cmd, timeoutMs);

  // readiness poll — the machine's own loopback, curl with a node fallback
  // (the factory-base snapshot's bare ssh bash session has proved to lack
  // tools the agent's interactive shell has). ALWAYS emits a code.
  const probeReady = async (): Promise<string> => {
    const r = await target.bash(
      [
        `command -v curl >/dev/null 2>&1 && { curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:${port}${spec.readiness_path || "/"} 2>/dev/null; exit 0; }`,
        `command -v node >/dev/null 2>&1 && { node -e "const u='http://127.0.0.1:${port}${spec.readiness_path || "/"}';require('http').get(u,r=>{console.log(r.statusCode);process.exit(0)}).on('error',()=>{console.log('000');process.exit(0)})" 2>/dev/null; exit 0; }`,
        `echo 000`,
      ].join("\n"),
      12000
    );
    return ((r.stdout || "").trim().split("\n").filter(Boolean).pop() ?? "000").trim();
  };

  try {
    if (spec.setup) {
      const res = await runIn(spec.setup);
      if (res.code !== 0) {
        return mkResults(false, `setup failed (exit ${res.code}): ${res.stderr.trim().slice(0, 300)}`);
      }
    }

    // foreground server in the machine, detached as its own session leader;
    // a previous run's group is killed first so ports are free
    const startScript = [
      `set -u`,
      goto,
      `if [ -f ${pidFile} ]; then OLD=$(cat ${pidFile} 2>/dev/null || true); [ -n "$OLD" ] && { kill -- -"$OLD" 2>/dev/null || kill "$OLD" 2>/dev/null || true; }; fi`,
      `rm -f ${pidFile} ${dirFile}`,
      `M=$(mktemp -d /tmp/pdfscen.XXXXXX)`,
      `printf %s ${b64s(spec.start)} | base64 -d > "$M/cmd.sh"`,
      `setsid bash "$M/cmd.sh" > "$M/log" 2>&1 &`,
      `echo $! > ${pidFile}`,
      `echo "$M" > ${dirFile}`,
      `echo STARTED`,
    ].join("\n");
    const started = await target.bash(startScript, 60000);
    if (started.timedOut || !started.stdout.includes("STARTED")) {
      return mkResults(false, `scenario start failed in machine: ${(started.stderr.trim() || started.stdout.trim()).slice(0, 300)}`);
    }

    const deadline = Date.now() + opts.readinessSeconds * 1000;
    let code = await probeReady();
    while (!/^[1-5]\d\d$/.test(code) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 3000));
      code = await probeReady();
    }
    if (!/^[1-5]\d\d$/.test(code)) {
      const logTail = await target.bash(`tail -c 1200 "$(cat ${dirFile})/log" 2>/dev/null || true`, 15000);
      // kernel-level evidence: WHO holds the port, and is the accept backlog
      // full — a server that binds but never accepts fills its backlog and
      // every connection attempt times out (bi-ai-ui #1, 2026-10-26: the
      // supervisor held 0.0.0.0:8120 with backlog 6/5 for the entire window
      // while its heartbeat claimed "alive")
      const sockState = await target.bash(
        `ss -tlnp 2>/dev/null | grep -E ":${port} " || netstat -tlnp 2>/dev/null | grep -E ":${port} " || echo "nothing listening on ${port}"`,
        15000
      );
      const detail = logTail.stdout.trim().slice(-500);
      const sockets = sockState.stdout.trim().slice(0, 400);
      return mkResults(
        false,
        `server never became ready within ${opts.readinessSeconds}s — it never answered on its OWN loopback inside the machine (last code ${code}); no host mapping is involved, the server itself is down. In-box socket state: ${sockets || "unavailable"} (a listener with a FULL Recv-Q/backlog binds but never accepts). (machine server.log tail: ${detail})`
      );
    }

    if (opts.onReady) {
      const err = await opts.onReady({ port, repoDir: target.repoDir });
      return err ? mkResults(false, err) : { name: spec.name, pass: true, results: [] };
    }

    // probes — the scenario's own commands and expectations, verbatim,
    // executed in the box with $PORT exported; results shape identical to
    // the host/compose lanes
    const results: ProbeResult[] = [];
    let pass = true;
    for (const probe of spec.probes) {
      const timeoutMs = probe.timeout_ms ?? parseMaxMs(probe.expect) ?? opts.defaultProbeMs;
      const res = await runIn(probe.command, Math.min(timeoutMs, 600000));
      const verdict = res.timedOut
        ? { pass: false, failed: `timed out after ${timeoutMs}ms` }
        : evalExpects(res.stdout, res.code, probe.expect);
      if (!verdict.pass) pass = false;
      results.push({ id: probe.id, description: probe.description, pass: verdict.pass, detail: verdict.failed ?? "ok" });
    }
    if (opts.afterProbes) {
      await opts.afterProbes({ port, repoDir: target.repoDir, probesPassed: pass });
    }
    return { name: spec.name, pass, results };
  } finally {
    // remote kill first (needs the gateway reachable), then teardown —
    // cancellation never skips it
    try {
      await target.bash(
        [
          `if [ -f ${pidFile} ]; then P=$(cat ${pidFile}); { kill -- -"$P" 2>/dev/null || kill "$P" 2>/dev/null || true; }; fi`,
          `if [ -f ${dirFile} ]; then D=$(cat ${dirFile}); rm -rf "$D"; fi`,
          `rm -f ${pidFile} ${dirFile}`,
        ].join("\n"),
        30000
      );
      if (spec.teardown) await runIn(spec.teardown);
    } catch {}
  }
}
