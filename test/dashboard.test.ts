import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/ledger";
import { parseSecretsFile } from "../src/secrets";

// the dashboard module reads STATE_DIR/FACTORYD_URL at import — point them at
// temp fixtures before the dynamic import
const dir = mkdtempSync(join(tmpdir(), "pdfdash-"));
process.env.DASHBOARD_STATE_DIR = dir;
const keyFile = join(dir, "dashboard.env");
writeFileSync(keyFile, "DASHBOARD_API_KEY=scoped-test\n");
process.env.DASHBOARD_ENV_FILE = keyFile;
const fakeCalls: { method: string; path: string; key: string | null; body: string }[] = [];
const fakeFactoryd = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    const body = req.method === "GET" ? "" : await req.text();
    fakeCalls.push({ method: req.method, path: u.pathname, key: req.headers.get("x-api-key"), body });
    if (u.pathname === "/models") return Response.json({ providers: [{ name: "river", models: [] }] });
    if (u.pathname === "/models/providers") return Response.json({ ok: true, provider: { name: "newp" } });
    if (u.pathname.startsWith("/models/providers/")) return Response.json({ ok: true, removed: u.pathname.split("/").pop() });
    if (u.pathname === "/models/smoke") return Response.json({ ok: true, provider: "river", model: "glm", latency_ms: 3 });
    if (/^\/repos\/[^/]+\/secrets$/.test(u.pathname)) {
      if (req.method === "GET")
        return Response.json({ slug: "demo", path: "/x/secrets.env", expected: ["A"], set: [], missing: ["A"] });
      return Response.json({ ok: true, vars: 1, changed: ["A"], deleted: [], set: ["A"], missing: [] });
    }
    if (/^\/repos\/[^/]+\/unblock$/.test(u.pathname) && body.includes('"issue":13'))
      return Response.json(
        { dropped: false, refused: true, note: "a lap may be LIVE for #13 — re-run with force after it finishes" },
        { status: 409 }
      );
    if (/^\/repos\/[^/]+\/(tick|pause|unpause|unblock|acceptance\/run|security\/scan)$/.test(u.pathname))
      return Response.json({ ok: true, path: u.pathname });
    if (/^\/repos\/[^/]+\/config$/.test(u.pathname)) return Response.json({ slug: "demo", config: { models: {} } });
    if (/^\/repos\/[^/]+\/models$/.test(u.pathname)) return Response.json({ slug: "demo", config: { models: {} }, warnings: [] });
    if (/^\/repos\/[^/]+\/settings$/.test(u.pathname)) return Response.json({ config: { attempts: 4 }, warnings: [] });
    if (/^\/repos\/[^/]+\/scenario$/.test(u.pathname))
      return Response.json({ slug: "demo", kind: "runtime", scenario: { name: "runtime" } });
    if (/^\/repos\/[^/]+\/scenario\/lint$/.test(u.pathname)) return Response.json({ ok: true, warnings: [] });
    if (u.pathname === "/cleanup") return Response.json({ log: ["clean"] });
    return Response.json({ error: "not found" }, { status: 404 });
  },
});
process.env.DASHBOARD_FACTORYD_URL = `http://127.0.0.1:${fakeFactoryd.port}`;
afterAll(() => fakeFactoryd.stop(true));

const { secret, computeSummary, listLaps, listProjects, lapDetail, parseSession, readSession, matchArtifacts, secretNamesSet, route } = await import("../bin/dashboard");
const { actionError } = await import("../dashboard-ui/src/lib/action-error");
const { settingsDiff } = await import("../dashboard-ui/src/lib/settings-diff");
const { assignmentPatch } = await import("../dashboard-ui/src/lib/assignment-patch");

const R1 = "techafreshh/alpha";
const R2 = "techafreshh/beta";

const led = new Ledger(":memory:");
// in-progress lap with stages (one done, one running)
led.claim(R1, 5);
led.setIssue(R1, 5, { state: "in_progress", attempts: 2, pr: 12 });
const lap1 = led.startLap(R1, 5);
const s1 = led.startStage(R1, 5, lap1, "implement", 1, "m/x");
led.endStage(s1, "ok", { input_tokens: 1000, output_tokens: 500 });
led.startStage(R1, 5, lap1, "review", 1, "m/y"); // left open = currently running

// merged lap with tokens
led.claim(R2, 9);
led.setIssue(R2, 9, { state: "merged", attempts: 1 });
const lap2 = led.startLap(R2, 9);
const s2 = led.startStage(R2, 9, lap2, "plan", 1, "m/x");
led.endStage(s2, "ok", { input_tokens: 2000, output_tokens: 800, cost: 0.5 });
led.endLap(lap2, "merged", "PR #1");

// blocked row whose last stage failed on billing across the whole chain
led.claim(R2, 11);
led.setIssue(R2, 11, { state: "blocked", attempts: 3, last_error: "no commits ahead of base" });
const lap3 = led.startLap(R2, 11);
const s3 = led.startStage(R2, 11, lap3, "plan", 1, "river/glm:low");
led.endStage(s3, "provider_error", null, "402 insufficient balance",
  JSON.stringify([{ model: "river/glm:low", outcome: "provider_error", error: "402: Insufficient Balance" }]));
led.endLap(lap3, "blocked", "plan stage failed");

mkdirSync(join(dir, "repos", "alpha"), { recursive: true });
writeFileSync(join(dir, "repos", "alpha", "config.json"), JSON.stringify({ repo: R1, env: { mode: "instabox" }, secrets: ["STRIPE_KEY", "RESEND_KEY", "EMPTY_KEY"] }));
writeFileSync(join(dir, "repos", "alpha", "secrets.env"), 'STRIPE_KEY=sk_live_dashboard\nEMPTY_KEY=""\n');
writeFileSync(join(dir, "repos", "alpha", "paused"), "2026-11-01T00:00:00.000Z every model failed on billing\n");
mkdirSync(join(dir, "repos", "beta"), { recursive: true });
writeFileSync(join(dir, "repos", "beta", "config.json"), JSON.stringify({ repo: R2, limits: { daily_attempts: 1 } }));
writeFileSync(join(dir, "laps.log"),
  `[2026-11-01T00:00:00.000Z] [beta] lap #9 "Add the beta widget" (attempt base 1, PR: none)\n` +
  `[2026-11-01T00:15:00.000Z] scheduler: started 2 repo tick(s), 0 still running\n`);

describe("computeSummary (read-only overview)", () => {
  const s = computeSummary(led.db);

  test("the live lap shows its issue, PR, and the stage running right now", () => {
    expect(s.live.length).toBe(1);
    const lap = s.live[0];
    expect(lap.slug).toBe("alpha");
    expect(lap.issue_number).toBe(5);
    expect(lap.pr).toBe(12);
    expect(lap.stage.stage).toBe("review");
    expect(lap.stage.ended_at).toBeNull();
  });

  test("needs-you lists blocked issues, paused repos with their reason, and billing-dead models", () => {
    const kinds = s.needs_you.map((n) => n.kind);
    expect(kinds).toContain("blocked");
    const paused = s.needs_you.find((n) => n.kind === "paused")!;
    expect(paused.slug).toBe("alpha");
    expect(paused.detail).toBe("every model failed on billing");
    const billing = s.needs_you.find((n) => n.kind === "billing")!;
    expect(billing.detail).toContain("river/glm");
  });

  test("KPIs, outcome and cost series cover today; scheduler pass comes from laps.log", () => {
    const today = new Date().toISOString().slice(0, 10);
    expect(s.kpis.merged_today).toBe(1);
    expect(s.kpis.cost_today).toBe(0.5);
    const day = s.outcomes_by_day.find((d) => d.day === today)! as Record<string, any>;
    expect(day.merged).toBe(1);
    expect(day.running).toBe(1);
    expect(day.blocked).toBe(1);
    expect(s.cost_by_day.length).toBe(30);
    expect(s.scheduler.last_pass_at).toBe("2026-11-01T00:15:00.000Z");
  });

  test("a failing state backup shows up in needs-you", () => {
    writeFileSync(join(dir, "backup.json"), JSON.stringify({ last_ok_at: "2026-11-01T00:00:00.000Z", last_error: "connect ECONNREFUSED", last_error_at: "2026-11-01T01:00:00.000Z" }));
    const b = computeSummary(led.db).needs_you.find((n) => n.kind === "backup")!;
    expect(b.detail).toContain("ECONNREFUSED");
    writeFileSync(join(dir, "backup.json"), JSON.stringify({ last_ok_at: new Date().toISOString() }));
    expect(computeSummary(led.db).needs_you.some((n) => n.kind === "backup")).toBe(false);
  });

  test("model health is attributed from the fallback trail", () => {
    const h = s.model_health.find((m) => m.model === "river/glm:low")!;
    expect(h.last_outcome).toBe("billing");
  });
});

describe("listLaps (paged, filtered, sorted)", () => {
  test("filters by status and repo slug, pages, and carries titles from laps.log", () => {
    const all = listLaps(led.db, {});
    expect(all.total).toBe(3);
    const merged = listLaps(led.db, { outcome: "merged" });
    expect(merged.total).toBe(1);
    expect(merged.rows[0].title).toBe("Add the beta widget");
    expect(listLaps(led.db, { repo: "alpha" }).rows.map((r) => r.status)).toEqual(["running"]);
    const page = listLaps(led.db, { limit: 1, offset: 1, sort: "id", order: "asc" });
    expect(page.rows.length).toBe(1);
    expect(page.rows[0].id).toBe(lap2);
  });

  test("free-text search matches titles and issue numbers", () => {
    expect(listLaps(led.db, { q: "widget" }).rows.map((r) => r.id)).toEqual([lap2]);
    expect(listLaps(led.db, { q: "#11" }).rows.map((r) => r.id)).toEqual([lap3]);
  });

  test("sorting by cost puts the expensive lap first", () => {
    expect(listLaps(led.db, { sort: "cost", order: "desc" }).rows[0].id).toBe(lap2);
  });
});

describe("listProjects", () => {
  test("one row per repo with lap and issue stats", () => {
    const rows = listProjects(led.db);
    const beta = rows.find((r) => r.slug === "beta")!;
    expect(beta.laps).toBe(2);
    expect(beta.merged).toBe(1);
    expect(beta.issues_blocked).toBe(1);
    expect(rows.find((r) => r.slug === "alpha")!.running).toBe(true);
  });

  test("secrets readiness rides the row as names only — never values", () => {
    const rows = listProjects(led.db);
    const alpha = rows.find((r) => r.slug === "alpha")!;
    expect(alpha.secrets.expected).toBe(3);
    // STRIPE_KEY is set; RESEND_KEY is absent; EMPTY_KEY="" is an EMPTY value
    // (quotes stripped), so it counts as missing exactly like the tick gate
    expect(alpha.secrets.missing).toEqual(["RESEND_KEY", "EMPTY_KEY"]);
    const beta = rows.find((r) => r.slug === "beta")!;
    expect(beta.secrets).toEqual({ expected: 0, missing: [] });
    expect(JSON.stringify(rows)).not.toContain("sk_live_dashboard");
  });
});

describe("secretNamesSet (the dashboard's local copy of the secrets parse)", () => {
  test("agrees with src/secrets on trim, quote and empty-value semantics", () => {
    const corpus = [
      "# comment",
      "A=1",
      'B="x y"',
      "C='single'",
      'EMPTY=""',
      "SINGLE_EMPTY=''",
      'Q=\'"quoted"\'',
      "HASH=a#b",
      "URL=https://x.test/?a=1&b=2",
      "",
    ].join("\r\n");
    const fromSrc = new Set(
      Object.entries(parseSecretsFile(corpus))
        .filter(([, v]) => v !== "")
        .map(([k]) => k)
    );
    expect(secretNamesSet(corpus)).toEqual(fromSrc);
    expect(secretNamesSet(corpus)).toEqual(new Set(["A", "B", "C", "Q", "HASH", "URL"]));
  });
});

describe("sessions", () => {
  const stream = [
    { type: "session", id: "s1", timestamp: "2026-11-01T00:00:00.000Z", cwd: "/data/repo" },
    { type: "message_update", assistantMessageEvent: { delta: "x" } },
    { type: "message_end", message: { role: "user", content: [{ type: "text", text: "do the thing" }] } },
    { type: "message_end", message: { role: "assistant", model: "glm", provider: "river", stopReason: "toolUse",
      usage: { input: 10, output: 5, cacheRead: 2, cost: { total: 0.01 } },
      content: [{ type: "thinking", thinking: "I should list files" }, { type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } }] } },
    { type: "message_end", message: { role: "toolResult", toolCallId: "t1", toolName: "bash", isError: false, content: [{ type: "text", text: "README.md" }] } },
    { type: "message_end", message: { role: "assistant", model: "glm", provider: "river",
      content: [{ type: "thinking", thinking: "", thinkingSignature: "enc" }, { type: "text", text: "done" }] } },
  ].map((e) => JSON.stringify(e)).join("\n") + '\n{"type":"message_end","mess';

  test("a stage stream parses into messages with thinking, tool calls and results", () => {
    const p = parseSession(stream);
    expect(p.header.id).toBe("s1");
    expect(p.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(p.messages[1].parts[0]).toEqual({ type: "thinking", text: "I should list files", redacted: false });
    expect(p.messages[1].parts[1]).toMatchObject({ type: "tool_call", name: "bash" });
    expect(p.messages[3].parts[0]).toMatchObject({ type: "thinking", redacted: true });
    expect(p.stats).toMatchObject({ turns: 2, tool_calls: 1, thinking: 1, thinking_redacted: 1, input: 10 });
    expect(p.truncated).toBe(true); // capped raw: last line cut mid-JSON
  });

  test("host session files (type: message) parse the same way", () => {
    const host = [
      { type: "session", id: "h1", timestamp: "2026-11-01T00:00:00.000Z" },
      { type: "model_change", provider: "meta", modelId: "muse" },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "PLAN: x" }] } },
    ].map((e) => JSON.stringify(e)).join("\n");
    expect(parseSession(host).messages[0].parts[0]).toEqual({ type: "text", text: "PLAN: x" });
  });

  test("readSession refuses paths outside the issue's session files", () => {
    const issue = join(dir, "repos", "beta", "issues", "9");
    mkdirSync(issue, { recursive: true });
    writeFileSync(join(issue, "plan-1.jsonl"), stream);
    expect(readSession("beta", 9, "plan-1.jsonl")!.messages.length).toBe(4);
    expect(readSession("beta", 9, "../../config.json")).toBeNull();
    expect(readSession("beta", 9, "plan.md")).toBeNull();
    expect(readSession("../beta", 9, "plan-1.jsonl")).toBeNull();
  });

  test("files pair with the stage whose window they were written in; an older lap's overwritten file does not", () => {
    const stages = [
      { id: 1, stage: "plan", attempt: 1, started_at: "2026-11-01T10:00:00.000Z", ended_at: "2026-11-01T10:05:00.000Z" },
      { id: 2, stage: "implement", attempt: 1, started_at: "2026-11-01T10:05:00.000Z", ended_at: "2026-11-01T10:20:00.000Z" },
    ];
    const files = [
      { file: "plan-1.jsonl", stage: "plan", attempt: 1, started: "2026-11-01T10:00:01.000Z", ended: "2026-11-01T10:05:00.000Z", bytes: 1, kind: "machine" as const },
      // written by a LATER lap of the same issue: outside this lap
      { file: "implement-1.jsonl", stage: "implement", attempt: 1, started: "2026-11-02T09:00:00.000Z", ended: "2026-11-02T09:20:00.000Z", bytes: 1, kind: "machine" as const },
    ];
    const { byStage, extra } = matchArtifacts(stages, files, { started_at: "2026-11-01T10:00:00.000Z", ended_at: "2026-11-01T10:30:00.000Z" });
    expect(byStage.get(1)?.file).toBe("plan-1.jsonl");
    expect(byStage.has(2)).toBe(false);
    expect(extra).toEqual([]);
  });

  test("lapDetail returns stages, matched artifacts and the plan", () => {
    const issue = join(dir, "repos", "beta", "issues", "9");
    writeFileSync(join(issue, "plan.md"), "PLAN: widget");
    const end = new Date(led.recentStages(R2, 10).find((s) => s.id === s2)!.ended_at!);
    writeFileSync(join(issue, "plan-1.jsonl"), stream.replace("2026-11-01T00:00:00.000Z", end.toISOString()));
    utimesSync(join(issue, "plan-1.jsonl"), end, end);
    const d = lapDetail(led.db, lap2)!;
    expect(d.lap.title).toBe("Add the beta widget");
    expect(d.plan).toBe("PLAN: widget");
    expect(d.stages[0].artifact?.file).toBe("plan-1.jsonl");
    expect(lapDetail(led.db, 99999)).toBeNull();
  });
});

describe("computeScheduling (slot pools, queue, lanes, merge queues)", async () => {
  const { computeScheduling, effectivePriority: dashEff, POOL_NAMES } = await import("../bin/dashboard");
  const alloc = await import("../src/allocator");
  const R3 = "techafreshh/gamma";
  const sl = new Ledger(":memory:");
  mkdirSync(join(dir, "repos", "gamma"), { recursive: true });
  writeFileSync(join(dir, "repos", "gamma", "config.json"), JSON.stringify({ repo: R3, env: { mode: "instabox" }, scheduling: { parallel: true, max_lanes: 2, spill_over: true, priority: "high" } }));
  const now = Date.now();
  const iso = (minAgo: number) => new Date(now - minAgo * 60_000).toISOString();
  // a lease on boxd for an instabox repo (spilled), bound to a live lap
  sl.claim(R3, 21);
  const lap = sl.startLap(R3, 21);
  sl.startStage(R3, 21, lap, "implement", 1, "m/x");
  const leased = alloc.requestSlot(sl, { repo: R3, slug: "gamma", lane: 0, pools: ["instabox", "boxd"], priority: "high", extraLane: false }, now - 5 * 60_000);
  sl.db.query("UPDATE slot_requests SET state = 'granted', pool = 'boxd', granted_at = ?, issue_number = 21, lap_id = ? WHERE id = ?").run(iso(4), lap, leased);
  // waiting: an extra lane (high) and an old low first lane that aged to high
  alloc.requestSlot(sl, { repo: R3, slug: "gamma", lane: 1, pools: ["instabox", "boxd"], priority: "high", extraLane: true }, now - 2 * 60_000);
  alloc.requestSlot(sl, { repo: R1, slug: "alpha", lane: 0, pools: ["instabox"], priority: "low", extraLane: false }, now - 90 * 60_000);
  const mq = sl.mergeQueueEnter(R3, 21, lap);
  sl.mergeQueueSet(mq, "reverifying");
  const done = sl.mergeQueueEnter(R3, 20, lap - 1);
  sl.mergeQueueSet(done, "merged");

  const s = computeScheduling(sl.db, now);

  test("POOL_NAMES mirrors allocator POOLS — the dashboard copies it by the no-imports rule", () => {
    expect([...POOL_NAMES]).toEqual([...alloc.POOLS]);
  });

  test("pools count leases against caps; waiting counts by first preference", () => {
    // all six machine platforms appear on the Scheduling page, even with no
    // repo using them yet
    expect(s.pools.map((p) => p.pool)).toEqual(["instabox", "boxd", "daytona", "e2b", "instavm", "docker-cloud"]);
    expect(s.pools.find((p) => p.pool === "daytona")).toMatchObject({ cap: 5, used: 0, waiting: 0 });
    expect(s.pools.find((p) => p.pool === "e2b")).toMatchObject({ cap: 10, used: 0, waiting: 0 });
    expect(s.pools.find((p) => p.pool === "instavm")).toMatchObject({ cap: 5, used: 0, waiting: 0 });
    expect(s.pools.find((p) => p.pool === "docker-cloud")).toMatchObject({ cap: 5, used: 0, waiting: 0 });
    expect(s.pools.find((p) => p.pool === "boxd")).toMatchObject({ cap: 10, used: 1 });
    expect(s.pools.find((p) => p.pool === "instabox")).toMatchObject({ cap: 5, used: 0, waiting: 2 });
  });

  test("the waiting queue is in grant order with priority after aging", () => {
    expect(s.waiting.map((w) => [w.slug, w.lane, w.effective, w.position])).toEqual([
      ["alpha", 0, "high", 1], // first lane, aged low → high after 90 min
      ["gamma", 1, "high", 2], // extra lane waits behind every first lane
    ]);
  });

  test("leases show the lap's stage and whether they spilled", () => {
    expect(s.leases[0]).toMatchObject({ slug: "gamma", issue: 21, pool: "boxd", spilled: true });
    expect(s.leases[0].stage.stage).toBe("implement");
    expect(s.spills.map((x) => [x.slug, x.pool, x.own])).toEqual([["gamma", "boxd", "instabox"]]);
  });

  test("lanes group a parallel repo's leases; merge queues split open from recent", () => {
    const g = s.lanes.find((l) => l.slug === "gamma")!;
    expect(g).toMatchObject({ parallel: true, max_lanes: 2, priority: "high", waiting: 1 });
    expect(g.laps.map((l) => l.issue)).toEqual([21]);
    const q = s.merge_queues.find((m) => m.slug === "gamma")!;
    expect(q.open.map((r: any) => [r.issue_number, r.state])).toEqual([[21, "reverifying"]]);
    expect(q.recent.map((r: any) => [r.issue_number, r.state])).toEqual([[20, "merged"]]);
  });

  test("a request waiting over an hour shows up in needs-you", () => {
    const n = computeSummary(sl.db).needs_you.filter((x) => x.kind === "slot_wait");
    expect(n.length).toBe(1);
    expect(n[0].slug).toBe("alpha");
    expect(n[0].detail).toContain("machine slot on instabox");
  });

  test("the dashboard's effectivePriority copy agrees with the allocator's", () => {
    for (const base of ["low", "normal", "high"] as const)
      for (const m of [0, 29, 30, 59, 60, 61, 200]) {
        const at = new Date(now - m * 60_000).toISOString();
        expect(dashEff(base, at, now, 30)).toBe(alloc.effectivePriority(base, at, now, 30));
      }
  });
});

describe("secret (machine-panel keys: environment first, then the key file)", () => {
  const NAME = "PDF_TEST_PANEL_KEY";
  const file = join(dir, "panel.env");
  const withEnv = (v: string | undefined, fn: () => void) => {
    const saved = process.env[NAME];
    if (v === undefined) delete process.env[NAME];
    else process.env[NAME] = v;
    try {
      fn();
    } finally {
      if (saved === undefined) delete process.env[NAME];
      else process.env[NAME] = saved;
    }
  };
  writeFileSync(file, `OTHER=x\n${NAME}="from-file"\n`);

  test("the environment variable wins over the file", () => {
    withEnv("from-env", () => expect(secret(NAME, file)).toBe("from-env"));
  });
  test("the file is used when the variable is unset", () => {
    withEnv(undefined, () => expect(secret(NAME, file)).toBe("from-file"));
  });
  test("an empty variable falls back to the file", () => {
    withEnv("", () => expect(secret(NAME, file)).toBe("from-file"));
  });
  test("neither the variable nor a readable file gives null", () => {
    withEnv(undefined, () => expect(secret(NAME, join(dir, "missing.env"))).toBeNull());
  });
});

describe("dashboard model-admin proxy (writes stay in the daemon)", () => {
  const url = (p: string) => new URL(`http://dash${p}`);
  const req = (p: string, init?: RequestInit) => new Request(`http://dash${p}`, init);

  test("GET /api/models forwards with the scoped dashboard key", async () => {
    fakeCalls.length = 0;
    const r = await route(url("/api/models"), req("/api/models"));
    expect(r!.status).toBe(200);
    expect(fakeCalls).toEqual([{ method: "GET", path: "/models", key: "scoped-test", body: "" }]);
  });

  test("POST /api/models/providers refuses cross-origin and proxies same-origin", async () => {
    fakeCalls.length = 0;
    const cross = await route(
      url("/api/models/providers"),
      req("/api/models/providers", {
        method: "POST",
        headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site", "content-type": "application/json" },
        body: "{}",
      })
    );
    expect(cross!.status).toBe(403);
    expect(fakeCalls.length).toBe(0);

    const ok = await route(
      url("/api/models/providers"),
      req("/api/models/providers", {
        method: "POST",
        headers: { origin: "http://dash", "x-forwarded-host": "dash", "content-type": "application/json" },
        body: '{"id":"newp"}',
      })
    );
    expect(ok!.status).toBe(200);
    expect(fakeCalls).toEqual([{ method: "POST", path: "/models/providers", key: "scoped-test", body: '{"id":"newp"}' }]);
  });

  test("DELETE and smoke route through the daemon", async () => {
    fakeCalls.length = 0;
    const del = await route(
      url("/api/models/providers/river"),
      req("/api/models/providers/river", { method: "DELETE", headers: { origin: "http://dash", "x-forwarded-host": "dash" } })
    );
    expect(del!.status).toBe(200);
    expect(fakeCalls[0]).toMatchObject({ method: "DELETE", path: "/models/providers/river", key: "scoped-test" });

    const smoke = await route(
      url("/api/models/smoke"),
      req("/api/models/smoke", {
        method: "POST",
        headers: { origin: "http://dash", "x-forwarded-host": "dash", "content-type": "application/json" },
        body: '{"provider":"river","model":"glm"}',
      })
    );
    expect(smoke!.status).toBe(200);
    expect(fakeCalls[1]).toMatchObject({ method: "POST", path: "/models/smoke", body: '{"provider":"river","model":"glm"}' });
  });

  test("GET/POST /api/secrets proxy names/status and write-only patches", async () => {
    fakeCalls.length = 0;
    const read = await route(url("/api/secrets?slug=demo"), req("/api/secrets?slug=demo"));
    expect(read!.status).toBe(200);
    expect(fakeCalls[0]).toMatchObject({ method: "GET", path: "/repos/demo/secrets", key: "scoped-test" });

    const cross = await route(
      url("/api/secrets"),
      req("/api/secrets", {
        method: "POST",
        headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site", "content-type": "application/json" },
        body: JSON.stringify({ slug: "demo", set: { A: "v" } }),
      })
    );
    expect(cross!.status).toBe(403);

    const write = await route(
      url("/api/secrets"),
      req("/api/secrets", {
        method: "POST",
        headers: { origin: "http://dash", "x-forwarded-host": "dash", "content-type": "application/json" },
        body: JSON.stringify({ slug: "demo", set: { A: "v" } }),
      })
    );
    expect(write!.status).toBe(200);
    expect(fakeCalls[1]).toMatchObject({
      method: "POST",
      path: "/repos/demo/secrets",
      key: "scoped-test",
      body: '{"set":{"A":"v"}}',
    });

    const noSlug = await route(
      url("/api/secrets"),
      req("/api/secrets", {
        method: "POST",
        headers: { origin: "http://dash", "x-forwarded-host": "dash", "content-type": "application/json" },
        body: "{}",
      })
    );
    expect(noSlug!.status).toBe(400);
  });

  test("POST /api/actions/* proxies control-plane writes with the scoped key", async () => {
    fakeCalls.length = 0;
    const tick = await route(
      url("/api/actions/tick"),
      req("/api/actions/tick", {
        method: "POST",
        headers: { origin: "http://dash", "x-forwarded-host": "dash", "content-type": "application/json" },
        body: JSON.stringify({ slug: "demo" }),
      })
    );
    expect(tick!.status).toBe(200);
    expect(fakeCalls[0]).toMatchObject({ method: "POST", path: "/repos/demo/tick", key: "scoped-test", body: "{}" });

    const pause = await route(
      url("/api/actions/pause"),
      req("/api/actions/pause", {
        method: "POST",
        headers: { origin: "http://dash", "x-forwarded-host": "dash", "content-type": "application/json" },
        body: JSON.stringify({ slug: "demo", paused: false }),
      })
    );
    expect(pause!.status).toBe(200);
    expect(fakeCalls[1].path).toBe("/repos/demo/unpause");

    const unblock = await route(
      url("/api/actions/unblock"),
      req("/api/actions/unblock", {
        method: "POST",
        headers: { origin: "http://dash", "x-forwarded-host": "dash", "content-type": "application/json" },
        body: JSON.stringify({ slug: "demo", issue: 7, prune: true }),
      })
    );
    expect(unblock!.status).toBe(200);
    expect(fakeCalls[2]).toMatchObject({ path: "/repos/demo/unblock", body: '{"issue":7,"prune":true,"force":false}' });

    const cleanup = await route(
      url("/api/actions/cleanup"),
      req("/api/actions/cleanup", {
        method: "POST",
        headers: { origin: "http://dash", "x-forwarded-host": "dash", "content-type": "application/json" },
        body: "{}",
      })
    );
    expect(cleanup!.status).toBe(200);
    expect(fakeCalls[3]).toMatchObject({ path: "/cleanup", key: "scoped-test" });

    const cross = await route(
      url("/api/actions/tick"),
      req("/api/actions/tick", {
        method: "POST",
        headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site", "content-type": "application/json" },
        body: JSON.stringify({ slug: "demo" }),
      })
    );
    expect(cross!.status).toBe(403);
    expect(fakeCalls.length).toBe(4);
  });

  test("a refused unblock keeps its 409 note and the UI surfaces it, not 'HTTP 409'", async () => {
    fakeCalls.length = 0;
    const res = await route(
      url("/api/actions/unblock"),
      req("/api/actions/unblock", {
        method: "POST",
        headers: { origin: "http://dash", "x-forwarded-host": "dash", "content-type": "application/json" },
        body: JSON.stringify({ slug: "demo", issue: 13 }),
      })
    );
    expect(res!.status).toBe(409);
    const body = (await res!.json()) as any;
    expect(body.note).toContain("may be LIVE");
    expect(body.error).toBeUndefined();
    expect(actionError(body, 409)).toContain("may be LIVE");
    // an error body still wins, and a bodiless failure keeps the status text
    expect(actionError({ error: "nope" }, 422)).toBe("nope");
    expect(actionError({}, 500)).toBe("HTTP 500");
  });

  test("unblock rejects a non-positive or fractional issue at the proxy", async () => {
    for (const issue of [null, true, 0, -1, 1.5, "7"]) {
      const res = await route(
        url("/api/actions/unblock"),
        req("/api/actions/unblock", {
          method: "POST",
          headers: { origin: "http://dash", "x-forwarded-host": "dash", "content-type": "application/json" },
          body: JSON.stringify({ slug: "demo", issue }),
        })
      );
      expect(res!.status).toBe(422);
    }
  });

  test("settingsDiff clears a deleted key with null and omits unchanged subtrees", () => {
    const original = {
      limits: { daily_cost_usd: 3, daily_attempts: 60 },
      attempts: 4,
      ui: { enabled: true },
      skip_labels: ["wontfix"],
    };
    const next = { limits: { daily_cost_usd: 5 }, attempts: 4, ui: { enabled: true }, skip_labels: [] };
    expect(settingsDiff(original, next, ["limits", "attempts", "ui", "skip_labels"])).toEqual({
      limits: { daily_cost_usd: 5, daily_attempts: null },
      skip_labels: [],
    });
    // a deleted top-level key, and a no-op edit that sends nothing
    expect(settingsDiff(original, {}, ["limits", "attempts"])).toEqual({ limits: null, attempts: null });
    expect(settingsDiff(original, original, ["limits", "attempts", "ui"])).toEqual({});
    // keys outside the allowlist never enter the patch
    expect(settingsDiff({}, { env: { mode: "host" } }, ["limits"])).toEqual({});
  });

  test("assignmentPatch writes only changed fields so inheritance survives", () => {
    const base = [
      { stage: "default", override: true, unset: false, provider: "a", model: "m", thinking: "high", fallback: "x/y" },
      { stage: "implement", override: true, unset: false, provider: "a", model: "m", thinking: "high", fallback: "x/y" },
    ];
    const current = {
      models: {
        default: { provider: "a", model: "m", thinking: "high", fallback: ["x/y"] },
        implement: { provider: "a", model: "m" },
      },
    };
    // an untouched override writes nothing, so it keeps inheriting
    // thinking/fallback from models.default
    expect(assignmentPatch(base.map((r) => ({ ...r })), base, current.models)).toEqual({});
    // a clear sends only the explicit null / []
    const cleared = base.map((r) => ({ ...r }));
    cleared[1].thinking = "";
    expect(assignmentPatch(cleared, base, current.models)).toEqual({ implement: { thinking: null } });
    const noFb = base.map((r) => ({ ...r }));
    noFb[1].fallback = "";
    expect(assignmentPatch(noFb, base, current.models)).toEqual({ implement: { fallback: [] } });
    // a newly created override writes provider/model, not inherited fields
    const wasInherit = base.map((r, i) => (i === 1 ? { ...r, override: false } : { ...r }));
    expect(assignmentPatch(base.map((r) => ({ ...r })), wasInherit, { default: { provider: "a", model: "m" } })).toEqual({
      implement: { provider: "a", model: "m" },
    });
    // an unset default row is not silently filled with roster[0]
    const unset = [{ stage: "default", override: true, unset: true, provider: "", model: "", thinking: "", fallback: "" }];
    expect(assignmentPatch(unset, unset, { default: {} })).toEqual({});
    // changing only the default thinking sends only that key
    const dRows = base.map((r) => ({ ...r }));
    dRows[0].thinking = "low";
    expect(assignmentPatch(dRows, base, current.models)).toEqual({ default: { thinking: "low" } });
  });

  test("GET /api/config and POST /api/models/assign proxy the assignment path", async () => {
    fakeCalls.length = 0;
    const cfgRead = await route(url("/api/config?slug=demo"), req("/api/config?slug=demo"));
    expect(cfgRead!.status).toBe(200);
    expect(fakeCalls[0]).toMatchObject({ method: "GET", path: "/repos/demo/config", key: "scoped-test" });

    const assign = await route(
      url("/api/models/assign"),
      req("/api/models/assign", {
        method: "POST",
        headers: { origin: "http://dash", "x-forwarded-host": "dash", "content-type": "application/json" },
        body: JSON.stringify({ slug: "demo", models: { default: { provider: "river", model: "glm" } } }),
      })
    );
    expect(assign!.status).toBe(200);
    expect(fakeCalls[1]).toMatchObject({
      method: "POST",
      path: "/repos/demo/models",
      key: "scoped-test",
      body: '{"models":{"default":{"provider":"river","model":"glm"}}}',
    });
  });

  test("settings and scenario lint proxy through the daemon", async () => {
    fakeCalls.length = 0;
    const cfg = await route(
      url("/api/settings"),
      req("/api/settings", {
        method: "POST",
        headers: { origin: "http://dash", "x-forwarded-host": "dash", "content-type": "application/json" },
        body: JSON.stringify({ slug: "demo", patch: { attempts: 4 } }),
      })
    );
    expect(cfg!.status).toBe(200);
    expect(fakeCalls[0]).toMatchObject({ method: "POST", path: "/repos/demo/settings", body: "{\"attempts\":4}", key: "scoped-test" });

    const read = await route(url("/api/scenario?slug=demo&kind=holdout"), req("/api/scenario?slug=demo&kind=holdout"));
    expect(read!.status).toBe(200);
    expect(fakeCalls[1]).toMatchObject({ method: "GET", path: "/repos/demo/scenario", key: "scoped-test" });

    const lint = await route(
      url("/api/scenario/lint"),
      req("/api/scenario/lint", {
        method: "POST",
        headers: { origin: "http://dash", "x-forwarded-host": "dash", "content-type": "application/json" },
        body: JSON.stringify({ slug: "demo", kind: "runtime", content: '{"name":"runtime"}' }),
      })
    );
    expect(lint!.status).toBe(200);
    expect(fakeCalls[2]).toMatchObject({
      method: "POST",
      path: "/repos/demo/scenario/lint",
      key: "scoped-test",
      body: JSON.stringify({ kind: "runtime", content: '{"name":"runtime"}' }),
    });
  });

  test("a missing scoped key is a clear 503, not a silent file write", async () => {
    writeFileSync(keyFile, "");
    const r = await route(url("/api/models"), req("/api/models"));
    expect(r!.status).toBe(503);
    expect((await r!.json()).error).toMatch(/DASHBOARD_API_KEY/);
    writeFileSync(keyFile, "DASHBOARD_API_KEY=scoped-test\n");
  });
});
