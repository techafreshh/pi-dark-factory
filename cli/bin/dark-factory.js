#!/usr/bin/env node
/**
 * dark-factory — drive a pi-dark-factory over HTTP(S) from any OS with
 * Node >= 18. Zero dependencies; the Windows/macOS/Linux twin of the VPS's
 * Python `factory-remote` (same verbs, same REST surface, same output
 * shapes), so the docs and muscle memory stay identical.
 *
 *   npx @techafresh/dark-factory status
 *   npm i -g @techafresh/dark-factory && dark-factory status
 *
 * Config (first run):  dark-factory setup <url> <key>
 *   stores {url, key} in ~/.dark-factory/config.json.
 *   Env DARK_FACTORY_URL / DARK_FACTORY_API_KEY override the file per shell.
 *
 * /health is open (no key); every other verb sends X-Api-Key. The key is a
 * factory edge key — treat the file like a password.
 *
 * Exit code 0 = success, 1 = error (message on stderr).
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const TIMEOUT_FAST = 60_000;
const TIMEOUT_SLOW = 1_800_000; // backlog slicing / design run an LLM server-side (reasoning models can be slow)
const TIMEOUT_TOOLS = 3_600_000; // host-tools installs a browser toolchain (apt + downloads)
const STREAM_IDLE_MS = 120_000; // session follow: abort when no bytes land
const RECONNECT_MS = 5_000;

/* ANSI paint — colors only on a real terminal (NO_COLOR respected, and
 * --format json/--raw paths stay untouched so scripts parse clean). Every
 * formatter takes the painter as an optional argument; tests capture plain
 * text because bun test pipes stdout. */
const PAINT_CODES = {
  bold: ["1", 22], dim: ["2", 22], cyan: ["36", 39], green: ["32", 39],
  red: ["31", 39], yellow: ["33", 39], gray: ["90", 39], magenta: ["35", 39],
};
export function paint(on) {
  const p = {};
  for (const [k, [code, off]] of Object.entries(PAINT_CODES)) p[k] = (s) => (on ? `\x1b[${code}m${s}\x1b[0m` : s);
  p.header = (s) => (on ? `\x1b[1;36m${s}\x1b[0m` : s);
  p.on = on;
  return p;
}
const NO_PAINT = paint(false);
const colorWanted = () => process.stdout.isTTY && !process.env.NO_COLOR && process.env.FORCE_COLOR !== "0";

const ISSUE_STATE_COLOR = {
  merged: "green", delivered: "green", blocked: "red", "needs-info": "red",
  in_progress: "yellow", claimed: "yellow", queued: "cyan", open: "cyan",
};
const section = (P, label) => `\n\n${P.header(`── ${label} ` + "─".repeat(Math.max(2, 46 - label.length)))}`;

const VALUE_FLAGS = ["--repo", "--tail", "--issue", "--json", "--file", "--branch", "--prd-file", "--max", "--url", "--key", "--format", "--platform", "--name", "--seed", "--seed-kind", "--alias", "--from", "--notes", "--out"];
const BOOL_FLAGS = ["--raw", "--follow", "-f", "--think", "--lint", "--dump", "--test", "--create", "--prune", "--force", "--status", "--help", "-h", "--wait", "--yes"];

export function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (VALUE_FLAGS.includes(t)) {
      const v = argv[++i];
      if (v === undefined) return { error: `${t} needs a value` };
      a[t.slice(2)] = v;
    } else if (BOOL_FLAGS.includes(t)) {
      a[t.replace(/^-+/, "")] = true;
    } else if (t.startsWith("-")) {
      return { error: `unknown flag ${t}` };
    } else a._.push(t);
  }
  if (a.h) a.help = true; // -h and --help are the same verb-level help
  return a;
}

export function configPaths(home = homedir()) {
  return { file: join(home, ".dark-factory", "config.json") };
}

/* Connection resolution mirrors the n8n CLI: inline flags beat env vars beat
 * the stored config file. */
function loadConfig(home, override = {}) {
  const pick = (flagVal, envVal) => (flagVal ? [flagVal, "flags"] : envVal ? [envVal, "env"] : [undefined, undefined]);
  const [u, uTag] = pick(override.url, process.env.DARK_FACTORY_URL);
  const [k, kTag] = pick(override.key, process.env.DARK_FACTORY_API_KEY);
  const url = (u || "").replace(/\/+$/, "");
  const key = k || "";
  if (url && key) return { url, key, source: [...new Set([uTag, kTag])].join("+") };
  const { file } = configPaths(home);
  try {
    const cfg = JSON.parse(readFileSync(file, "utf8"));
    return {
      url: (u || cfg.url || "").replace(/\/+$/, ""),
      key: k || cfg.key || "",
      source: [...new Set([uTag, kTag].filter(Boolean).concat("file"))].join("+"),
      file,
    };
  } catch {
    if (!(u || k))
      throw new Error(
        "not set up — run `dark-factory setup <url> <key>`, or set DARK_FACTORY_URL and DARK_FACTORY_API_KEY"
      );
    return { url, key, source: [...new Set([uTag, kTag].filter(Boolean))].join("+"), file };
  }
}

export function makeApi(cfg, fetchImpl = fetch) {
  return async function api(method, path, body = undefined, opts = {}) {
    const { timeout = TIMEOUT_FAST, allowStatus = [], needKey = true } = opts;
    const headers = { "Content-Type": "application/json" };
    if (needKey) headers["X-Api-Key"] = cfg.key;
    let res;
    try {
      res = await fetchImpl(cfg.url + path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeout),
      });
    } catch (e) {
      throw new Error(
        `${method} ${path} failed to connect: ${e?.cause?.code || e?.name || e} — wrong URL? factoryd down?`
      );
    }
    let payload = {};
    const text = await res.text().catch(() => "");
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { raw: text };
      }
    }
    if (!res.ok && !allowStatus.includes(res.status)) {
      throw new Error(`${method} ${path} -> HTTP ${res.status}: ${payload.error ?? text.slice(0, 200)}`);
    }
    return { status: res.status, body: payload };
  };
}

/* ── output (pure formatters so tests assert strings, not stdio) ────────── */

export function formatStatus(body, P = NO_PAINT) {
  const L = [];
  const repos = body.repos ?? [];
  const issues = body.issues ?? [];
  const busy = repos.filter((r) => r.in_flight > 0).length;
  const blocked = issues.filter((i) => i.state === "blocked").length;
  L.push(
    P.bold(`${repos.length} repo${repos.length === 1 ? "" : "s"}`) +
      ` · ${busy} in flight · ${blocked ? P.red(String(blocked) + " blocked") : "none blocked"}`
  );
  if (repos.length) {
    L.push("");
    for (const r of repos) {
      const chainS =
        r.chain === -1
          ? P.dim("unknown (GitHub probe >5s)")
          : !r.chain
            ? "none (all delivered/blocked)"
            : P.cyan(String(r.chain));
      const flight = r.in_flight > 0 ? P.yellow(`in flight: ${r.in_flight}`) : `in flight: 0`;
      L.push(`${P.bold(r.slug)} ${P.gray(`(${r.repo})`)} — chain: ${chainS} · ${flight}`);
      const acc = r.acceptance;
      if (acc) {
        const bits = [`prd ${acc.prd_stored ? "stored" : "none"}`, `gen ${acc.gen}`];
        if (acc.last) bits.push(`walk ${acc.last.status}`);
        if (acc.last_security) bits.push(`security ${acc.last_security.status}`);
        L.push(`  ${P.gray(bits.join(" · "))}`);
      }
      if (r.secrets?.missing?.length) L.push(`  ${P.yellow(`missing secrets: ${r.secrets.missing.join(", ")}`)}`);
    }
  }
  const mq = (body.merge_queue ?? []).filter((q) => !["merged", "bounced"].includes(q.state));
  if (mq.length) {
    L.push(section(P, "merge queue"));
    for (const q of mq) L.push(`  ${q.repo} #${q.issue_number} ${q.state}${q.detail ? ` — ${q.detail}` : ""} (lap ${q.lap_id})`);
  }
  const pools = (body.pools ?? []).filter((p) => p.cap > 0);
  if (pools.length) {
    L.push(section(P, "machine slots"));
    for (const p of pools) {
      const extra = [p.waiting ? `${p.waiting} waiting` : "", p.parked ? `${p.parked} parked` : ""].filter(Boolean).join(" · ");
      L.push(`  ${p.pool}: ${p.used}/${p.cap} used${extra ? ` · ${extra}` : ""}`);
    }
  }
  L.push(section(P, "ledger"));
  for (const i of issues) {
    const stateC = P[ISSUE_STATE_COLOR[i.state] ?? "dim"](P.bold(`[${i.state}]`));
    L.push(
      `${P.cyan(`#${i.issue_number}`)} ${i.repo} ${stateC} attempts=${i.attempts}${i.pr ? " PR#" + P.cyan(String(i.pr)) : ""} — ${(i.last_error || "").slice(0, 120)}`
    );
  }
  L.push(section(P, "recent laps"));
  for (const l of body.laps ?? []) {
    const outcome = l.outcome ?? "…";
    const oc = /merged|success|ok/.test(outcome) ? P.green(outcome) : /blocked|fail|reject/.test(outcome) ? P.red(outcome) : outcome;
    L.push(`${P.dim(`#${l.id}`)} ${l.repo} issue=${l.issue_number ?? "-"} ${oc} ${(l.detail || "").slice(0, 100)}`);
  }
  L.push(section(P, "recent stages"));
  for (const s of body.stages ?? []) {
    const exit = s.exit ?? "…";
    const ec = exit === "ok" ? P.green(exit) : /fail|error|timeout/.test(exit) ? P.red(exit) : exit;
    L.push(`${P.dim(`#${s.id}`)} ${s.stage} a${s.attempt} ${s.model} ${ec} tok=${s.input_tokens}/${s.output_tokens}`);
  }
  const wts = body.worktrees ?? [];
  if (wts.length) {
    L.push(section(P, "worktrees"));
    for (const w of wts) L.push(`  ${w}`);
  }
  return L.join("\n");
}

export function formatDoctor(health, status, P = NO_PAINT) {
  const L = [`${P.green("✔")} factoryd: ${P.bold(health.service)} v${health.version} — ${P.green("reachable")}`];
  if (health.laptop_key_set === false) L.push(`${P.red("✘")} laptop key: NOT provisioned in factoryd.env — the dedicated second key is unset daemon-side`);
  const wt = health.web_tools ?? {};
  if (wt.extension_on_host && wt.key_set) L.push(`${P.green("✔")} web tools: OK — pi extension installed, TINYFISH_API_KEY set`);
  else {
    const missing = [];
    if (!wt.extension_on_host) missing.push("pi extension not synced to ~/.pi/agent/extensions (a lap will install it on first stage)");
    if (!wt.key_set) missing.push("TINYFISH_API_KEY unset in factoryd.env — web_search/web_fetch will error until it is");
    L.push(`${P.yellow("⚠")} web tools: ` + missing.join("; "));
  }
  const dc = health.docker_cloud;
  if (dc && dc.configured === true) L.push(`${P.green("✔")} docker-cloud: DOCKER_ID + DOCKER_PAT configured`);
  else if (dc && dc.configured === false)
    L.push(`${P.yellow("⚠")} docker-cloud: ${!dc.id_set ? "DOCKER_ID" : "DOCKER_PAT"} unset in factoryd.env — docker-cloud repos cannot create sandboxes`);
  const sched = health.scheduler_minutes;
  L.push(
    sched
      ? `${P.green("✔")} scheduler: daemon, every ${sched} min`
      : `${P.yellow("⚠")} scheduler: daemon scheduler off — expects the systemd timer (pi-factory.timer); not verifiable from here`
  );
  const pools = health.pools ?? [];
  if (pools.length) {
    const line = pools
      .map((p) => `${p.pool} ${p.used}/${p.cap}${p.waiting ? ` (+${p.waiting} waiting)` : ""}${p.parked ? ` (+${p.parked} parked)` : ""}`)
      .join(" · ");
    L.push(`${P.green("✔")} machine slots: ${line}`);
  }
  const mq = (status.merge_queue ?? []).filter((q) => !["merged", "bounced"].includes(q.state));
  if (mq.length)
    L.push(`${P.yellow("⚠")} merge queue: ${mq.length} open — ${mq.map((q) => `${q.repo}#${q.issue_number} ${q.state}`).join(", ")}`);
  const sb = health.shared_base ?? {};
  const bases = health.bases ?? (sb.snapshot ? { "shared-base": sb } : {});
  if (Object.keys(bases).length) {
    for (const [alias, info] of Object.entries(bases)) {
      L.push(``);
      const platforms = info.platforms && typeof info.platforms === "object" ? Object.entries(info.platforms).filter(([, p]) => p && p.snapshot) : [];
      if (platforms.length) {
        L.push(`${P.cyan(alias)} →`);
        for (const [mode, p] of platforms) {
          L.push(`  ${P.bold(mode)}: ${P.bold(p.snapshot)} ${P.gray(`· baked ${(p.bakedAt ?? info.bakedAt ?? "?").slice(0, 10)}`)}`);
          if (p.contents) L.push(P.gray(`    contents: ${p.contents}`));
        }
        if (info.contents) L.push(P.gray(`  contents: ${info.contents}`));
      } else if (info.snapshot) {
        L.push(`${P.cyan(alias)} → ${P.bold(info.snapshot)} ${P.gray(`· template ${info.template ?? "?"} · baked ${(info.bakedAt ?? "?").slice(0, 10)}`)}`);
        if (info.contents) L.push(P.gray(`  contents: ${info.contents}`));
      } else {
        L.push(`${P.cyan(alias)} → ${P.yellow("no platform snapshots recorded yet")}`);
      }
    }
  } else {
    L.push(`${P.red("✘")} shared base: UNMAPPED — bake one on the VPS with: bun src/foreman.ts base bake --platform <instabox|boxd|daytona|e2b|docker-cloud> --name <versioned-name>`);
  }
  const n = (status.repos ?? []).length;
  L.push(``);
  L.push(`${P.green("✔")} auth OK — ${P.bold(String(n))} repo(s) onboarded`);
  if (n) L.push(P.gray("repos: " + status.repos.map((r) => r.slug).join(", ")));
  return L.join("\n");
}

export function formatModels(body, P = NO_PAINT) {
  const providers = body.providers ?? [];
  if (!providers.length) return body.note || "no providers configured";
  const L = ["", ""];
  for (const p of providers) {
    L.push(`${P.bold(p.name)} ${P.gray(`· ${p.api ?? ""} · ${p.baseUrl ?? ""}`)}`);
    for (const m of p.models ?? []) {
      let t = "";
      if (m.thinking) {
        t = ` · thinking: ${m.thinking.supported.join(",")}`;
        if (m.thinking.unsupported?.length) t += ` ${P.red(`(NOT: ${m.thinking.unsupported.join(",")})`)}`;
      } else t = ` · thinking: ${P.gray("provider default")}`;
      L.push(`  ${P.cyan(m.id)} — reasoning=${m.reasoning ? "yes" : "no"} · ctx=${m.contextWindow}${t}`);
    }
    L.push("");
  }
  L.push(P.gray("config writes validate against this roster: unknown providers and unsupported thinking levels reject"));
  return L.join("\n");
}

/* ── verbs ──────────────────────────────────────────────────────────────── */

async function cmdSetup(a, ctx) {
  const [url, key] = a._;
  if (!url || !key) throw new Error("usage: dark-factory setup <url> <key>");
  const { file } = configPaths(ctx.home);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify({ url: url.replace(/\/+$/, ""), key }, null, 2) + "\n");
  try {
    chmodSync(file, 0o600);
  } catch {
    /* Windows: NTFS perms are user-scope by default in the profile dir */
  }
  ctx.out(`stored config at ${file}\ntry it: dark-factory doctor`);
  if (isCleartextRemote(url)) {
    ctx.err(`warning: ${url} is plain http:// to a non-local host, so the API key travels in cleartext. Use https:// unless this is a trusted network.`);
  }
  return 0;
}

/** http:// to anything but loopback. An unparsable URL gets no warning. */
function isCleartextRemote(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "http:") return false;
  const h = u.hostname;
  return !(h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1" || h.endsWith(".localhost"));
}

async function cmdWhere(a, ctx) {
  const cfg = loadConfig(ctx.home);
  const { file } = configPaths(ctx.home);
  ctx.out(`url: ${cfg.url}\nkey: ${cfg.key ? "set (" + cfg.key.slice(0, 4) + "…)" : "MISSING"}\nsource: ${cfg.source}\nfile: ${file}${existsSync(file) ? "" : " (absent)"}`);
  return 0;
}

async function cmdHealth(a, ctx) {
  const { body } = await ctx.api("GET", "/health", undefined, { needKey: false, timeout: 10_000 });
  ctx.out(JSON.stringify(body, null, 2));
  return 0;
}

async function cmdDoctor(a, ctx) {
  const health = (await ctx.api("GET", "/health", undefined, { needKey: false, timeout: 10_000 })).body;
  const status = (await ctx.api("GET", "/status")).body;
  if (a.format === "json") {
    ctx.out(JSON.stringify({ health, status }, null, 2));
    return 0;
  }
  ctx.out(formatDoctor(health, status, ctx.colors));
  return 0;
}

async function cmdStatus(a, ctx) {
  const { body } = await ctx.api("GET", "/status" + (a.repo ? `?slug=${encodeURIComponent(a.repo)}` : ""));
  if (a.raw || a.format === "json") {
    ctx.out(JSON.stringify(body, null, 2));
    return 0;
  }
  ctx.out(formatStatus(body, ctx.colors));
  return 0;
}

async function cmdLogs(a, ctx) {
  const q = [];
  if (a.repo) q.push(`slug=${encodeURIComponent(a.repo)}`);
  if (a.tail) q.push(`tail=${a.tail}`);
  const { body } = await ctx.api("GET", "/logs" + (q.length ? "?" + q.join("&") : ""));
  if (a.format === "json") {
    ctx.out(JSON.stringify(body, null, 2));
    return 0;
  }
  const P = ctx.colors;
  for (const line of body.lines ?? []) {
    if (!P.on) { ctx.out(line); continue; }
    const m = /^(\[[^\]]+\])( \[([^\]]+)\])?(.*)$/.exec(line);
    if (!m) { ctx.out(line); continue; }
    const tag = m[2] ? " " + P.cyan(m[2]) : "";
    const body = m[4].replace(/\b(merged|unblocked|updated|green)\b/g, P.green("$1"))
                     .replace(/\b(blocked|failedpaused)\b/g, P.yellow("$1"))
                     .replace(/\b(error|refused|cannot|died)\b/gi, P.red("$1"));
    ctx.out(P.gray(m[1]) + tag + body);
  }
  return 0;
}

async function cmdModels(a, ctx) {
  const { body } = await ctx.api("GET", "/models");
  if (a.format === "json") {
    ctx.out(JSON.stringify(body, null, 2));
    return 0;
  }
  ctx.out(formatModels(body, ctx.colors));
  return 0;
}

function paintStreamLine(line, P) {
  if (!P.on) return line;
  if (line.startsWith("▶")) return P.cyan(line);
  if (line.startsWith("⎸")) return P.gray(line);
  if (line.startsWith("⋯")) return P.magenta(line);
  if (line.startsWith("✔")) return P.green(line);
  if (line.startsWith("·") || line.startsWith("──")) return P.gray(line);
  return line;
}

async function streamOnce(a, ctx) {
  const qs = [];
  if (a.follow) qs.push("follow=1");
  if (a.think) qs.push("think=1");
  if (a.issue) qs.push(`issue=${a.issue}`);
  const path = `/session/${encodeURIComponent(a._[0])}` + (qs.length ? "?" + qs.join("&") : "");
  const ctrl = new AbortController();
  let idle = setTimeout(() => ctrl.abort(new Error("idle timeout")), STREAM_IDLE_MS);
  const bump = () => {
    clearTimeout(idle);
    idle = setTimeout(() => ctrl.abort(new Error("idle timeout")), STREAM_IDLE_MS);
  };
  let res;
  try {
    res = await ctx.rawFetch(cfg_.url + path, { headers: { "X-Api-Key": cfg_.key }, signal: ctrl.signal });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let payload = {};
      try {
        payload = JSON.parse(text || "{}");
      } catch {}
      throw Object.assign(new Error(`GET ${path} -> HTTP ${res.status}: ${payload.error ?? text.slice(0, 200)}`), { status: res.status });
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bump();
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        ctx.out(paintStreamLine(buf.slice(0, i + 1).trimEnd(), P_));
        buf = buf.slice(i + 1);
      }
    }
    if (buf) ctx.out(paintStreamLine(buf.trimEnd(), P_));
  } finally {
    clearTimeout(idle);
  }
}

let cfg_; // streamOnce needs url/key without re-loading per reconnect
let P_ = NO_PAINT; // stream painter, set by cmdSession from the run context

async function cmdSession(a, ctx) {
  const cfg = loadConfig(ctx.home);
  cfg_ = cfg;
  P_ = ctx.colors ?? NO_PAINT;
  for (;;) {
    try {
      await streamOnce(a, ctx);
      if (!a.follow) return 0;
      ctx.out("\n── stream ended by server, reconnecting in 5s (Ctrl-C to stop) ──");
      await new Promise((r) => setTimeout(r, RECONNECT_MS));
    } catch (e) {
      if (e?.name === "AbortError" && e?.message === "idle timeout") throw e;
      if (!a.follow) throw new Error(`session stream failed: ${e?.cause?.code || e}`);
      ctx.out("\n── stream dropped, reconnecting in 5s (Ctrl-C to stop) ──");
      await new Promise((r) => setTimeout(r, RECONNECT_MS));
    }
  }
}

async function cmdOnboard(a, ctx) {
  const { body } = await ctx.api("POST", "/repos", { repo: a._[0] });
  if (body.already) {
    ctx.out(`already onboarded: ${body.config_path}`);
    return 0;
  }
  ctx.out(
    `onboarded ${body.repo} (slug: ${body.slug}, branch: ${body.default_branch}, ports: ${(body.ports ?? []).join(" + ")})`
  );
  ctx.out("wrote:");
  for (const f of body.config_written ?? []) ctx.out(`  ${f}`);
  ctx.out("next: push your config decisions with the config verb (models, env, required_checks);");
  ctx.out("next: draft the design baseline with `design SLUG --prd-file PRD.md --out DESIGN.md`, review it and commit DESIGN.md;");
  ctx.out("next: draft the agent rules (AGENTS.md) from the repo + PRD, lint with `agents SLUG --lint --file AGENTS.md`, review it and commit AGENTS.md;");
  ctx.out("next: push scenarios with the scenario verb;");
  ctx.out("then backlog + tick.");
  return 0;
}

async function cmdConfig(a, ctx) {
  const slug = a._[0];
  if (!a.json) {
    const { body } = await ctx.api("GET", `/repos/${encodeURIComponent(slug)}/config`);
    ctx.out(`effective config for ${slug} — complete, nothing filtered:`);
    ctx.out(JSON.stringify(body.config ?? {}, null, 2));
    return 0;
  }
  let patch;
  try {
    patch = JSON.parse(a.json);
  } catch (e) {
    throw new Error(`--json is not valid JSON: ${e.message}`);
  }
  const { body } = await ctx.api("POST", `/repos/${encodeURIComponent(slug)}/config`, patch);
  ctx.out("config updated: " + body.config_path);
  ctx.out(JSON.stringify(body.config ?? {}, null, 2));
  // switching to a machine mode: tell the operator NOW if the fleet dev base
  // for that platform is missing, instead of failing the first lap later
  const mode = patch?.env?.mode;
  if (["instabox", "boxd", "daytona", "e2b", "docker-cloud"].includes(mode)) {
    try {
      const bases = (await ctx.api("GET", "/bases")).body;
      if (!bases?.bases?.["shared-base"]?.platforms?.[mode]?.snapshot)
        ctx.out(
          `\nwarn: shared-base has no ${mode} snapshot yet — bake it: dark-factory base ensure --platform ${mode} --yes --wait`
        );
    } catch {
      // a base read must never fail the config write
    }
  }
  return 0;
}

async function cmdScenario(a, ctx) {
  const [slug, kind] = a._;
  if (kind !== "runtime" && kind !== "holdout") throw new Error("kind must be runtime or holdout");
  const enc = encodeURIComponent(slug);
  if (a.dump) {
    const { body } = await ctx.api("GET", `/repos/${enc}/scenario?kind=${kind}`);
    ctx.out(JSON.stringify(body.scenario, null, 2));
    return 0;
  }
  if (a.test) {
    const body = { kind };
    if (a.branch) body.branch = a.branch;
    const resp = (await ctx.api("POST", `/repos/${enc}/scenario/test`, body, { timeout: TIMEOUT_SLOW })).body;
    const r = resp.result ?? {};
    const where = resp.machine ? `machine ${resp.machine}` : resp.mode ? `${resp.mode} VPS worktree` : "VPS worktree";
    ctx.out(`scenario ${kind} TEST vs ${resp.branch} (${where})`);
    if (!resp.machine && ["boxd", "daytona", "e2b", "instavm", "docker-cloud"].includes(resp.mode))
      ctx.out(`  note: ${resp.mode} has no machine-backed bench — the product ran on the factory host's VPS worktree`);
    if (r.error) ctx.out(`  SCENARIO ERROR: ${r.error}`);
    for (const p of r.results ?? []) ctx.out(`  [${p.pass ? "ok " : "FAIL"}] ${p.id} — ${String(p.detail ?? "").slice(0, 140)}`);
    ctx.out(`VERDICT: ${r.pass ? "ALL GREEN" : "FAILED"}`);
    return r.pass ? 0 : 1;
  }
  if (!a.file) throw new Error("provide --file F (write or --lint), --dump, or --test (execute the stored scenario without a lap)");
  const content = readFileSync(a.file, "utf8");
  if (a.lint) {
    const { body } = await ctx.api("PUT", `/repos/${enc}/scenario`, { kind, content, lint: true });
    ctx.out(`LINT OK for ${kind}.json (nothing written)`);
    for (const w of body.warnings ?? []) ctx.out(`  warn: ${w}`);
    return 0;
  }
  const { body } = await ctx.api("PUT", `/repos/${enc}/scenario`, { kind, content });
  ctx.out(`${kind}.json updated for ${slug}: ${body.path}`);
  return 0;
}

async function cmdProveGates(a, ctx) {
  const resp = (
    await ctx.api("POST", `/repos/${encodeURIComponent(a._[0])}/prove-gates`, {}, { timeout: TIMEOUT_SLOW })
  ).body;
  ctx.out(JSON.stringify(resp, null, 2));
  return resp.verdict === "healthy" ? 0 : 1;
}

async function cmdDiscoveries(a, ctx) {
  const resp = (
    await ctx.api("POST", `/repos/${encodeURIComponent(a._[0])}/discoveries`, { file: !!a.file }, { timeout: TIMEOUT_SLOW })
  ).body;
  if (!a.file) {
    for (const d of resp.discoveries ?? [])
      ctx.out(`#${d.issue} (attempt ${d.attempt}) ${d.title}\n  ${d.claim}\n  why: ${d.why}`);
    ctx.out(`-- ${resp.count ?? 0} discovery(ies); re-run with --file to open deduped issues`);
  } else {
    for (const f of resp.filed ?? []) ctx.out(`filed #${f.issue}: ${f.title}`);
    ctx.out(`-- ${(resp.filed ?? []).length} filed of ${resp.count ?? 0} harvested`);
  }
  return 0;
}

async function cmdBacklog(a, ctx) {
  const slug = a._[0];
  if (!a["prd-file"]) throw new Error("--prd-file is required");
  let prd;
  try {
    prd = readFileSync(a["prd-file"], "utf8");
  } catch {
    throw new Error(`PRD file not found: ${a["prd-file"]}`);
  }
  const body = (
    await ctx.api(
      "POST",
      `/repos/${encodeURIComponent(slug)}/backlog`,
      { prd_text: prd, dry_run: !a.create, max: Number(a.max ?? 40) },
      { timeout: TIMEOUT_SLOW }
    )
  ).body;
  ctx.out(`sliced ${body.sliced} issues; ${body.existing} already exist (deduped by title)`);
  if (!a.create) {
    ctx.out("PREVIEW (run again with --create to publish):");
    (body.preview ?? []).forEach((p, i) => {
      ctx.out(
        `${i + 1}. ${p.title}` + (p.depends?.length ? ` (depends: ${p.depends.join(", ")})` : "")
      );
    });
  } else {
    ctx.out("created / resolved:");
    for (const c of body.created ?? []) ctx.out(`  #${c.number}: ${c.title}`);
  }
  return 0;
}

async function cmdTick(a, ctx) {
  const slug = a._[0];
  const { status, body } = await ctx.api("POST", `/repos/${encodeURIComponent(slug)}/tick`, {}, { allowStatus: [409] });
  if (body.queued === false || status === 409)
    throw new Error("tick SKIPPED: " + body.skipped + " — retry when the running tick settles (only a `queued: <slug> #N` log line means a lap truly started)");
  ctx.out(`lap dispatched for ${body.slug} — follow with: dark-factory status --repo ${body.slug} (or logs)`);
  return 0;
}

async function cmdPause(a, ctx) {
  const slug = a._[0];
  await ctx.api("POST", `/repos/${encodeURIComponent(slug)}/pause`, {});
  ctx.out(`${slug} PAUSED — ticks skip it (an in-flight lap finishes); dark-factory unpause ${slug} to resume`);
  return 0;
}

async function cmdUnpause(a, ctx) {
  const slug = a._[0];
  await ctx.api("POST", `/repos/${encodeURIComponent(slug)}/unpause`, {});
  ctx.out(`${slug} UNPAUSED — the next tick picks it up; fire one now: dark-factory tick ${slug}`);
  return 0;
}

async function cmdUnblock(a, ctx) {
  const [slug, issue] = a._;
  const { body } = await ctx.api(
    "POST",
    `/repos/${encodeURIComponent(slug)}/unblock`,
    { issue: Number(issue), prune: !!a.prune, force: !!a.force },
    { allowStatus: [409] }
  );
  if (body.refused) {
    ctx.out(`REFUSED (${body.refused}): ${body.note}`);
    return 1;
  }
  ctx.out(JSON.stringify(body, null, 2));
  return 0;
}

async function cmdCleanup(a, ctx) {
  const { body } = await ctx.api("POST", "/cleanup", {}, { timeout: TIMEOUT_SLOW });
  for (const line of body.log ?? []) ctx.out(line);
  return 0;
}

/* ── acceptance (docs/acceptance.md): PRD-delivery loops + security audit ── */

async function cmdPrd(a, ctx) {
  const slug = a._[0];
  if (!a["prd-file"]) throw new Error("--prd-file is required");
  let prd;
  try {
    prd = readFileSync(a["prd-file"], "utf8");
  } catch {
    throw new Error(`PRD file not found: ${a["prd-file"]}`);
  }
  const { body } = await ctx.api("POST", `/repos/${encodeURIComponent(slug)}/prd`, { prd_text: prd });
  ctx.out(`prd stored at ${body.path} (acceptance generation ${body.gen})`);
  return 0;
}

/* ── onboarding design baseline (DESIGN.md) ─────────────────────────────── */

async function cmdDesign(a, ctx) {
  const slug = a._[0];
  const enc = encodeURIComponent(slug);
  if (a.lint) {
    if (!a.file) throw new Error("--file is required with --lint");
    let content;
    try {
      content = readFileSync(a.file, "utf8");
    } catch {
      throw new Error(`DESIGN.md file not found: ${a.file}`);
    }
    const { body } = await ctx.api("POST", `/repos/${enc}/design/lint`, { content });
    if (body.pass) {
      ctx.out(`DESIGN.md valid (${body.chars} chars): ${(body.sections ?? []).join(", ")}`);
      return 0;
    }
    ctx.out(`DESIGN.md invalid (${body.chars} chars):`);
    for (const issue of body.issues ?? []) ctx.out(`- ${issue}`);
    return 1;
  }
  if (!a["prd-file"]) throw new Error("--prd-file is required (or use --lint --file F)");
  let prd;
  try {
    prd = readFileSync(a["prd-file"], "utf8");
  } catch {
    throw new Error(`PRD file not found: ${a["prd-file"]}`);
  }
  const req = { prd_text: prd };
  if (a.notes !== undefined) req.notes = a.notes;
  const { body } = await ctx.api("POST", `/repos/${enc}/design`, req, { timeout: TIMEOUT_SLOW });
  if (a.out) {
    writeFileSync(a.out, body.content.endsWith("\n") ? body.content : body.content + "\n");
    ctx.out(`wrote ${a.out} (${body.chars} chars, ${body.attempts} attempt(s)) — review, then commit DESIGN.md at the repo root`);
  } else {
    ctx.out(body.content);
  }
  for (const w of body.warnings ?? []) ctx.out(`  warn: ${w}`);
  return 0;
}

/* ── onboarding agent operating manual (AGENTS.md) ──────────────────────── */

async function cmdAgents(a, ctx) {
  const slug = a._[0];
  const enc = encodeURIComponent(slug);
  if (!a.lint) throw new Error("agents currently supports --lint --file F (the onboarding skill authors AGENTS.md)");
  if (!a.file) throw new Error("--file is required with --lint");
  let content;
  try {
    content = readFileSync(a.file, "utf8");
  } catch {
    throw new Error(`AGENTS.md file not found: ${a.file}`);
  }
  const { body } = await ctx.api("POST", `/repos/${enc}/agents/lint`, { content });
  if (body.pass) {
    ctx.out(`AGENTS.md valid (${body.chars} chars): ${(body.sections ?? []).join(", ")}`);
    return 0;
  }
  ctx.out(`AGENTS.md invalid (${body.chars} chars):`);
  for (const issue of body.issues ?? []) ctx.out(`- ${issue}`);
  return 1;
}

/* ── per-repo product secrets (state/repos/<slug>/secrets.env, 600) ─────── */

async function cmdSecrets(a, ctx) {
  const slug = a._[0];
  const enc = encodeURIComponent(slug);
  if (a.file) {
    let content;
    try {
      content = readFileSync(a.file, "utf8");
    } catch {
      throw new Error(`secrets file not found: ${a.file}`);
    }
    const { body } = await ctx.api("POST", `/repos/${enc}/secrets`, { content });
    ctx.out(`secrets.env updated for ${slug}: ${body.vars} vars (${body.path})`);
    if ((body.missing ?? []).length) ctx.out(`declared but still missing: ${body.missing.join(", ")}`);
    return 0;
  }
  const { body } = await ctx.api("GET", `/repos/${enc}/secrets`);
  ctx.out(`expected: ${(body.expected ?? []).join(", ") || "(none declared in config)"}`);
  ctx.out(`set: ${(body.set ?? []).join(", ") || "(none)"}`);
  if ((body.missing ?? []).length) ctx.out(`missing: ${body.missing.join(", ")}`);
  ctx.out(`file: ${body.path} (values never leave the server)`);
  return 0;
}

async function cmdAcceptance(a, ctx) {
  const slug = a._[0];
  const enc = encodeURIComponent(slug);
  if (a.status) {
    const { body } = await ctx.api("GET", "/status");
    const repo = (body.repos ?? []).find((r) => r.slug === slug);
    if (!repo) throw new Error(`repo ${slug} not found in status`);
    const acc = repo.acceptance ?? {};
    ctx.out(`prd stored: ${acc.prd_stored ? "yes" : "no"} · generation ${acc.gen ?? 0}`);
    ctx.out(`walk verdict: ${acc.last ? `${acc.last.status} at ${acc.last.at}${acc.last.summary ? ` — ${acc.last.summary}` : ""}` : "never run"}`);
    ctx.out(`security verdict: ${acc.last_security ? `${acc.last_security.status} at ${acc.last_security.at}${acc.last_security.summary ? ` — ${acc.last_security.summary}` : ""}` : "never run"}`);
    return 0;
  }
  const { body } = await ctx.api("POST", `/repos/${enc}/acceptance/run`, {}, { timeout: TIMEOUT_SLOW });
  ctx.out(body.ran ? `acceptance walk: ${body.summary ?? (body.pass ? "PASS" : "FAILED")}` : `not run: ${body.reason ?? "unknown reason"}`);
  for (const f of body.filed ?? []) ctx.out(`  filed #${f.issue}: ${f.title}`);
  return body.ran && body.pass === false ? 1 : 0;
}

async function cmdSecurityScan(a, ctx) {
  const slug = a._[0];
  const { body } = await ctx.api("POST", `/repos/${encodeURIComponent(slug)}/security/scan`, {}, { timeout: TIMEOUT_SLOW });
  ctx.out(body.pass ? `security scan clean: ${body.summary}` : `security scan: ${body.summary}`);
  for (const f of body.filed ?? []) ctx.out(`  filed #${f.issue}: ${f.title}`);
  if (body.note) ctx.out(`  note: ${body.note}`);
  return body.pass ? 0 : 1;
}

async function cmdHostTools(a, ctx) {
  const { body } = await ctx.api("POST", "/host-tools", {}, { timeout: TIMEOUT_TOOLS });
  for (const line of body.lines ?? []) ctx.out(`  ${line}`);
  ctx.out(body.ok ? "host tools ready" : "host tools FAILED");
  return body.ok ? 0 : 1;
}

/* ── base snapshots + bakes (server-side detached jobs) ─────────────────── */

const BAKE_POLL_MS = () => Math.max(200, Number(process.env.DARK_FACTORY_BAKE_POLL_MS ?? 10_000));

async function pollBake(ctx, path, label) {
  const started = Date.now();
  for (;;) {
    const { body } = await ctx.api("GET", path, undefined, { timeout: 15_000 });
    const s = body.status;
    if (!s) throw new Error(`no bake status at ${path}`);
    if (s.state === "done") {
      ctx.out(`${label} done — snapshot ${s.snapshot ?? "?"}`);
      return 0;
    }
    if (s.state === "failed") throw new Error(`${label} FAILED: ${s.error ?? "unknown error"} — see logs --tail`);
    if (Date.now() - started > 4 * 3_600_000)
      throw new Error(`${label} still running after 4h — check logs --tail (the status may be stale)`);
    ctx.out(`  … ${label} ${s.state}${s.started_at ? ` since ${s.started_at}` : ""}`);
    await new Promise((r) => setTimeout(r, BAKE_POLL_MS()));
  }
}

async function cmdBase(a, ctx) {
  const sub = a._[0];
  if (!sub || sub === "list") {
    const { body } = await ctx.api("GET", "/bases");
    const bases = body.bases ?? {};
    if (!Object.keys(bases).length) {
      ctx.out("no base aliases — bake one: dark-factory base bake --platform daytona --name factory-dev-daytona-r1");
    } else {
      for (const [alias, info] of Object.entries(bases)) {
        ctx.out(`== ${alias} ==`);
        const platforms =
          info.platforms && typeof info.platforms === "object"
            ? Object.entries(info.platforms).filter(([, p]) => p && p.snapshot)
            : [];
        if (platforms.length) {
          for (const [p, e] of platforms) ctx.out(`  ${p}: ${e.snapshot}${e.bakedAt ? ` (${e.bakedAt})` : ""}`);
        } else if (info.snapshot) {
          ctx.out(`  (legacy/generic) ${info.snapshot}`);
        }
        if (info.contents) ctx.out(`  contents: ${info.contents}`);
      }
    }
    const running = (body.jobs ?? []).filter((j) => j && j.state === "running");
    if (running.length) {
      ctx.out("");
      for (const j of running) ctx.out(`baking ${j.platform}: ${j.name ?? "?"} — since ${j.started_at}`);
    }
    return 0;
  }
  if (sub === "bake") return cmdBaseBake(a, ctx);
  if (sub === "ensure") return cmdBaseEnsure(a, ctx);
  throw new Error(`base needs list | bake | ensure (got "${sub}")`);
}

async function cmdBaseBake(a, ctx) {
  const platform = a.platform;
  const name = a.name;
  if (!platform || !name) throw new Error("base bake needs --platform <instabox|boxd|daytona|e2b|docker-cloud> and --name <versioned-name>");
  const req = { platform, name };
  if (a.seed !== undefined) req.seed = a.seed;
  if (a["seed-kind"] !== undefined) req.seedKind = a["seed-kind"];
  if (a.alias !== undefined) req.alias = a.alias;
  const { status, body } = await ctx.api("POST", "/base/bake", req, { allowStatus: [409] });
  if (status === 409 || body.started === false)
    throw new Error(`base bake NOT started: ${body.reason ?? "a bake is already live"} — watch: dark-factory base list`);
  ctx.out(`base bake started: ${platform} ${name}${req.seed ? ` (seed ${req.seed})` : ""} — job running server-side`);
  if (!a.wait) {
    ctx.out("follow: dark-factory base list   (or re-run with --wait)");
    return 0;
  }
  return pollBake(ctx, `/base/bake/${encodeURIComponent(platform)}`, `base bake ${platform}`);
}

async function cmdBaseEnsure(a, ctx) {
  const platform = a.platform;
  if (!platform) throw new Error("base ensure needs --platform <instabox|boxd|daytona|e2b|docker-cloud>");
  const alias = a.alias || "shared-base";
  const { body } = await ctx.api("GET", "/bases");
  const mapped = body.bases?.[alias]?.platforms?.[platform]?.snapshot;
  if (mapped) {
    ctx.out(`${alias} already resolves ${platform} → ${mapped} — nothing to bake`);
    return 0;
  }
  const name = a.name || `factory-dev-${platform}-r1`;
  if (!a.yes) {
    ctx.out(`${alias} has no ${platform} snapshot. Would bake ${name}.`);
    ctx.out(`Re-run with --yes to spend the cloud time: dark-factory base ensure --platform ${platform} --yes${a.wait ? " --wait" : ""}`);
    return 1;
  }
  const req = { platform, name };
  if (a.seed !== undefined) req.seed = a.seed;
  if (a["seed-kind"] !== undefined) req.seedKind = a["seed-kind"];
  if (a.alias !== undefined) req.alias = a.alias;
  const { status, body: resp } = await ctx.api("POST", "/base/bake", req, { allowStatus: [409] });
  if (status === 409 || resp.started === false)
    throw new Error(`base bake NOT started: ${resp.reason ?? "a bake is already live"} — watch: dark-factory base list`);
  ctx.out(`base bake started: ${platform} ${name}${req.seed ? ` (seed ${req.seed})` : ""}`);
  if (!a.wait) {
    ctx.out("follow: dark-factory base list   (or re-run with --wait)");
    return 0;
  }
  return pollBake(ctx, `/base/bake/${encodeURIComponent(platform)}`, `base bake ${platform}`);
}

async function cmdBake(a, ctx) {
  const slug = a._[0];
  if (!slug) throw new Error("bake needs SLUG");
  const enc = encodeURIComponent(slug);
  const req = {};
  if (a.from !== undefined) req.from = a.from;
  if (a.name !== undefined) req.name = a.name;
  const { status, body } = await ctx.api("POST", `/repos/${enc}/bake`, req, { allowStatus: [409] });
  if (status === 409 || body.started === false)
    throw new Error(`bake NOT started: ${body.reason ?? "a bake is already live"} — watch: dark-factory logs --repo ${slug}`);
  ctx.out(`bake started for ${slug} — job running server-side`);
  if (!a.wait) {
    ctx.out(`follow: dark-factory logs --repo ${slug} --tail 50   (or re-run with --wait)`);
    return 0;
  }
  return pollBake(ctx, `/repos/${enc}/bake`, `bake ${slug}`);
}

const VERBS = {
  health: { min: 0, fn: cmdHealth },
  doctor: { min: 0, fn: cmdDoctor },
  models: { min: 0, fn: cmdModels },
  status: { min: 0, fn: cmdStatus },
  logs: { min: 0, fn: cmdLogs },
  session: { min: 1, fn: cmdSession },
  onboard: { min: 1, fn: cmdOnboard },
  config: { min: 1, fn: cmdConfig },
  scenario: { min: 2, fn: cmdScenario },
  "prove-gates": { min: 1, fn: cmdProveGates },
  discoveries: { min: 1, fn: cmdDiscoveries },
  backlog: { min: 1, fn: cmdBacklog },
  tick: { min: 1, fn: cmdTick },
  pause: { min: 1, fn: cmdPause },
  unpause: { min: 1, fn: cmdUnpause },
  unblock: { min: 2, fn: cmdUnblock },
  cleanup: { min: 0, fn: cmdCleanup },
  prd: { min: 1, fn: cmdPrd },
  design: { min: 1, fn: cmdDesign },
  agents: { min: 1, fn: cmdAgents },
  secrets: { min: 1, fn: cmdSecrets },
  acceptance: { min: 1, fn: cmdAcceptance },
  "security-scan": { min: 1, fn: cmdSecurityScan },
  "host-tools": { min: 0, fn: cmdHostTools },
  base: { min: 0, fn: cmdBase },
  bake: { min: 1, fn: cmdBake },
  setup: { min: 2, fn: cmdSetup, noApi: true },
  where: { min: 0, fn: cmdWhere, noApi: true },
};

/* `setup` needs no factory connection; everything else builds an api client */
export async function run(argv, ctx = {}) {
  const out = ctx.out ?? ((s) => process.stdout.write(String(s) + "\n"));
  const err = ctx.err ?? ((s) => process.stderr.write(String(s) + "\n"));
  const home = ctx.home;
  const a = parseArgs(argv);
  if (a.error) {
    err(a.error);
    return 2;
  }
  const verb = a._[0];
  if (!verb || verb === "help" || verb === "--help") {
    out(USAGE);
    return verb ? 0 : 2;
  }
  const def = VERBS[verb];
  if (!def) {
    err(`unknown verb: ${verb} (dark-factory help lists verbs)`);
    return 2;
  }
  if (a.help) {
    out(HELP[verb] ?? USAGE);
    return 0;
  }
  if (a._.length - 1 < def.min) {
    err(`${verb}: missing arguments (dark-factory help)`);
    return 2;
  }
  a._.shift(); // verbs see pure positionals; the verb name is dispatch, not data
  let api = ctx.api;
  if (!def.noApi) {
    if (!api) {
      try {
        const cfg = loadConfig(home, { url: a.url, key: a.key });
        cfg_ = cfg;
        api = makeApi(cfg, ctx.fetchImpl ?? fetch);
      } catch (e) {
        err(e.message);
        return 1;
      }
    }
  }
  const rawFetch = ctx.rawFetch ?? ctx.fetchImpl ?? fetch;
  const colors = ctx.colors ?? paint(ctx.color === undefined ? colorWanted() : ctx.color);
  const runCtx = { out, err, home, api, rawFetch, colors };
  try {
    return await def.fn(a, runCtx);
  } catch (e) {
    err(e.message);
    return 1;
  }
}

const HELP = {
  setup: `setup <url> <key>
Store the connection in ~/.dark-factory/config.json (chmod 600 where the OS
allows). Flags --url/--key override env/file per call; env vars
DARK_FACTORY_URL / DARK_FACTORY_API_KEY rank between flags and the file.
Examples: dark-factory setup https://pi-factory.techa.pro <edge-key>
          dark-factory setup http://localhost:8077 <api-key>   (a local Docker factory)`,
  where: `where
Show the active connection: url, masked key, which layer it came from
(flags > env > file), and the config file path.`,
  health: `health
The open /health endpoint — connectivity check without a key. Prints JSON.`,
  doctor: `doctor [--format json]
Auth + readiness sweep: health, web tools, stack bases, repo count. Flags a
half-provisioned laptop key (daemon-side) without shell access to the VPS.`,
  models: `models [--format json]
The LIVE provider roster from models.json (signing keys stripped). Config
patches validate against this roster — unknown providers and unsupported
thinking levels reject.`,
  status: `status [--repo SLUG] [--raw | --format json]
Claimable chain depth, in-flight laps, ledger rows, recent laps/stages,
worktrees. --repo scopes to one slug; --raw/--format json dump the full
response for scripting.`,
  logs: `logs [--repo SLUG] [--tail N] [--format json]
laps.log tail (default 200) — the audit spine. --format json returns the raw
{lines:[...]} payload.`,
  session: `session SLUG [-f|--follow] [--think] [--issue N]
Human-readable view of the repo's newest pi session. --follow streams live
and auto-reconnects 5s after drops (the server caps a stream at 4h); --think
includes the model's reasoning text; --issue pins one issue. Ctrl-C stops.`,
  onboard: `onboard OWNER/NAME
Write the config template, scenario templates and a port pair. Idempotent
("already" when done). Then: config → design (DESIGN.md) → agents (AGENTS.md)
→ scenario → backlog → tick.`,
  design: `design SLUG --prd-file F [--notes TEXT] [--out FILE]
Draft the repo-root DESIGN.md design baseline from the PRD with the repo's
plan model (spends tokens). The draft is validated against the UI gate rules
before it is returned; show it to the operator, iterate with --notes, and
commit it at the repo root (--out writes it locally).
design SLUG --lint --file F
Validate an edited DESIGN.md against the same rules as verify (no model
call, no write). Exit 1 with the missing sections/values when invalid.`,
  agents: `agents SLUG --lint --file F
Validate a repo-root AGENTS.md operating manual against the onboarding rules
(required sections, concrete commands, no placeholders/secrets, size budget).
No model call, no write; exit 1 lists what to fix. The onboarding skill drafts
AGENTS.md from the repo + PRD, then you review and commit it.`,
  config: `config SLUG [--json PATCH]
Read the COMPLETE effective config (nothing filtered — a filtered readback
once hid env.instabox.* and thinking). With --json, deep-merge a patch:
  dark-factory config app --json '{"pi":{"web":{"search":false}}}'
A successful patch bumps the inputs-epoch; two-writer rule: last write wins.`,
  scenario: `scenario SLUG runtime|holdout [--file F | --lint | --dump | --test [--branch B]]
Write + server-side validate a scenario (--file), dry-run validate (--lint —
ALWAYS lint before writing), print stored (--dump), or execute WITHOUT
spending a lap (--test; targets the repo's default branch unless --branch;
exit 1 on a failed verdict).`,
  "prove-gates": `prove-gates SLUG
Plant every probe against a product-shaped stub; the gates must trip. Exit 1
unless the verdict is "healthy".`,
  discoveries: `discoveries SLUG [--file]
List harvested reviewer observations (preview). --file opens deduped
[discovery] issues — that spends repo writes.`,
  backlog: `backlog SLUG --prd-file F [--max N] [--create]
Slice a PRD into dependency-ordered issues. Preview by default; --create
publishes. --max caps issues (40).`,
  tick: `tick SLUG
Fire a lap now — the pidfile arbitrates with the systemd timer, so this can
never double-run a lap. 409 = another tick is mid-flight; only a
'queued: <slug> #N' log line means a lap truly started.`,
  pause: `pause SLUG / unpause SLUG
Pull a repo off the tick wheel / put it back. Pause lets an in-flight lap
finish; unpause is picked up on the next tick (fire one: tick SLUG).`,
  unblock: `unblock SLUG ISSUE [--prune] [--force]
Drop the ledger row for a wedged issue. --prune also closes the PR, branch
and worktree; --force overrides the in-progress guard — only after verifying
the lap is actually dead.`,
  cleanup: `cleanup
Prune caches and kill stale pi workers on the VPS.`,
  prd: `prd SLUG --prd-file F
Store or replace the repo's PRD text WITHOUT slicing a new backlog — the
delivery contract the drain-time acceptance walk judges (backlog slicing
stores it automatically; this updates it). Bumps the acceptance generation:
a stale PASS never survives a new contract.`,
  secrets: `secrets SLUG [--file F]
Per-repo product credentials. Without --file: print the names the config
declares, which are set, which are missing. With --file: upload a local
env-file (KEY=VALUE lines) to state/repos/<slug>/secrets.env on the server —
values never ride the request URL, the transcript, or any read. The file is
stored 600, excluded from backups and snapshots, and injected into every
stage + scenario run of THIS repo only. Write the names into config first:
dark-factory config SLUG --json '{"secrets":["STRIPE_KEY"]}'`,
  acceptance: `acceptance SLUG [--status]
Run the drain-time PRD acceptance walk on demand (bypasses the daily cap):
serves the product the way verify does, runs the authored e2e suite, then
walks the whole stored PRD with agent-browser and files [prd-gap] issues for
everything the build does not deliver. --status prints the stored verdicts.`,
  "security-scan": `security-scan SLUG
Run the penthera security scan against merged main on demand. Findings at or
above the repo's acceptance.severity_floor file deduped [security] issues the
laps then fix.`,
  "host-tools": `host-tools
Install/verify the HOST-side acceptance toolchain: Chromium, the e2e
framework, agent-browser, penthera. Needed once per VPS for host/compose
repos (machine-mode repos get the toolchain via a re-bake instead).`,
  base: `base list | base bake --platform P --name N [--seed V] [--seed-kind template|snapshot|image|kit] [--alias A] [--wait] | base ensure --platform P [--alias A] [--name N] [--yes] [--wait]
List the shared base aliases and their PER-PLATFORM snapshots, or start a
server-side dev-base bake (instabox | boxd | daytona | e2b | docker-cloud). The laptop only
triggers it — the daemon runs a detached job (5–40 min) and the CLI polls
with --wait. InstaVM is excluded (3 GiB snapshot build disk).
base ensure is the "if needed" form: it exits 0 when shared-base already
resolves the platform; otherwise it only bakes with --yes.`,
  bake: `bake SLUG [--from BASE] [--name SNAPSHOT] [--wait]
Start a server-side bake of the repo's own golden snapshot (same detached-job
model as base bake; for repo-specific deps). A configured base alias is
LAYERED on: the bake boots that base, runs env.<platform>.bake and saves
<slug>-base (then switches the config to it). Empty snapshot = the platform
seed; literal = enrich that repo-owned snapshot in place. --from overrides the
boot base; --name overrides the output. Prefer the shared base for the
toolchain; use this when this repo needs its own environment layer.`,
};

const USAGE = `dark-factory — drive a pi-dark-factory over HTTP(S) (Node >= 18, zero deps)

setup <url> <key>                store connection in ~/.dark-factory/config.json
where                            show active connection config
health                           open endpoint — connectivity check
doctor                           connectivity + auth + version check
models                           the LIVE provider roster (keys stripped)
status [--repo SLUG] [--raw]     ledger, laps, stages, chain depth
logs [--repo SLUG] [--tail N]    laps.log tail (default 200)
session SLUG [-f|--follow] [--think] [--issue N]
                                 human-readable pi session view; --follow streams live
onboard OWNER/NAME               config + scenario templates + port pair
config SLUG [--json '{...}']     read the FULL effective config; --json deep-merges a patch
scenario SLUG runtime|holdout --file F [--lint]     write / dry-run-validate a scenario
scenario SLUG runtime|holdout --dump                  print the stored scenario
scenario SLUG runtime|holdout --test [--branch B]    execute WITHOUT spending a lap
prove-gates SLUG                 plant every probe; gates must trip
discoveries SLUG [--file]        list harvested findings; --file opens deduped issues
backlog SLUG --prd-file F [--max N] [--create]       slice a PRD (preview by default)
tick SLUG                        fire a lap now (pidfile arbitrates with the timer)
pause SLUG / unpause SLUG        pull a repo off / put it back on the tick wheel
unblock SLUG ISSUE [--prune] [--force]               drop a ledger row (optionally close PR/branch)
cleanup                          prune caches, kill stale pi workers
prd SLUG --prd-file F            store/replace the PRD the acceptance walks judge
design SLUG --prd-file F [--notes N] [--out DESIGN.md]   draft the PRD-derived DESIGN.md
design SLUG --lint --file DESIGN.md                      validate a DESIGN.md
agents SLUG --lint --file AGENTS.md                      validate the repo AGENTS.md operating manual
secrets SLUG [--file F]          per-repo product secrets: names/status, or upload values
acceptance SLUG [--status]       run (or read) the drain-time PRD acceptance walk
security-scan SLUG               penthera scan of merged main, findings become issues
host-tools                       install/verify the host browser + scanner toolchain
base list                        shared base aliases → per-platform snapshots
base bake --platform P --name N  start a server-side dev-base bake [--wait]
base ensure --platform P [--alias A] [--yes] bake only if the alias lacks the platform
bake SLUG [--from BASE] [--name SNAPSHOT] [--wait]   start a server-side per-repo bake

Env DARK_FACTORY_URL / DARK_FACTORY_API_KEY override the stored config;
inline --url / --key override everything (resolution: flags > env > file).
--format json gives machine-readable output on status/logs/models/doctor.
Every verb takes --help for its detailed usage (dark-factory unblock --help).
Exit codes: 0 success · 1 error or failed verdict · 2 usage.`;

/* ── entry: run when invoked directly (node, bun, npm bin shim) ─────────── */
// npm installs global bins as SYMLINKS: argv[1] is the symlink while
// import.meta.url is the resolved real file, so a plain URL comparison never
// matches and the bin exits silently (seen live on the published artifact —
// `node <path>` worked while the npm shim printed nothing). realpath BOTH
// sides so symlinked and direct invocation both count as main.
const isMain = (() => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  process.on("SIGINT", () => {
    process.stdout.write("\nbye\n");
    process.exit(0);
  });
  // exit via exitCode, never process.exit(): writes > 64KiB (status --format
  // json on a big fleet) flush to the pipes asynchronously, and a hard exit
  // truncates the remainder mid-JSON — seen live on pi-factory's real /status
  run(process.argv.slice(2)).then((code) => {
    process.exitCode = code ?? 0;
  });
}
