import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isLongRunningRequest, startFactoryd } from "../src/factoryd";
import { Ledger } from "../src/ledger";

const dir = mkdtempSync(join(tmpdir(), "pdfd-"));
const srv = startFactoryd({ stateDir: dir, port: 0, key: "test-key" });
const base = `http://127.0.0.1:${srv.port}/`;
afterAll(() => {
  srv.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

describe("factoryd (remote-control API)", () => {
  test("long-running routes disable Bun's 255s idle cap per request", () => {
    for (const [method, path] of [
      ["POST", "/repos/repoint/backlog"],
      ["POST", "/repos/repoint/design"],
      ["POST", "/repos/repoint/acceptance/run"],
      ["POST", "/repos/repoint/security/scan"],
      ["POST", "/models/providers"],
      ["GET", "/session/repoint"],
    ] as const)
      expect(isLongRunningRequest(method, path), `${method} ${path}`).toBe(true);
    for (const [method, path] of [
      ["GET", "/health"],
      ["GET", "/status"],
      ["POST", "/repos/repoint/tick"],
      ["GET", "/models"],
    ] as const)
      expect(isLongRunningRequest(method, path), `${method} ${path}`).toBe(false);
  });

  test("health is open and reports the service", async () => {
    const r = await fetch(base + "health");
    expect(r.status).toBe(200);
    const body = (await r.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.service).toBe("pi-dark-factory");
  });

  test("health reports the machine-slot pools from the ledger", async () => {
    const { requestSlot, grantPass } = await import("../src/allocator");
    const l = new Ledger(join(dir, "factory.db"));
    requestSlot(l, { repo: "acme/a", slug: "a", lane: 0, pools: ["boxd"], priority: "normal", extraLane: false });
    grantPass(l, Date.now(), { alive: () => true });
    l.db.close();
    const body = (await (await fetch(base + "health")).json()) as any;
    const boxd = body.pools.find((p: any) => p.pool === "boxd");
    expect(boxd).toMatchObject({ cap: 10, used: 1, waiting: 0 });
    expect(body.pools.find((p: any) => p.pool === "instabox").cap).toBe(5);
  });

  test("everything else requires the key", async () => {
    expect((await fetch(base + "status")).status).toBe(401);
    const bad = await fetch(base + "status", { headers: { "x-api-key": "wrong" } });
    expect(bad.status).toBe(401);
  });

  test("the laptop companion key authorizes like the primary (and both stay required)", async () => {
    process.env.DARK_FACTORY_LAPTOP_KEY = "laptop-key-test";
    const s2 = startFactoryd({ stateDir: dir, port: 0, key: "primary-test" });
    const b2 = `http://127.0.0.1:${s2.port}/`;
    try {
      expect((await fetch(b2 + "status", { headers: { "x-api-key": "laptop-key-test" } })).status).toBe(200);
      expect((await fetch(b2 + "status", { headers: { "x-api-key": "primary-test" } })).status).toBe(200);
      expect((await fetch(b2 + "status", { headers: { "x-api-key": "stranger" } })).status).toBe(401);
      expect((await fetch(b2 + "status")).status).toBe(401);
      const h = (await (await fetch(b2 + "health")).json()) as any;
      expect(h.laptop_key_set).toBe(true);
    } finally {
      s2.stop(true);
      delete process.env.DARK_FACTORY_LAPTOP_KEY;
    }
  });

  test("status echoes the ledger through the ops core", async () => {
    const ledger = new Ledger(join(dir, "factory.db"));
    ledger.claim("acme/app", 7);
    const r = await fetch(base + "status", { headers: { "x-api-key": "test-key" } });
    expect(r.status).toBe(200);
    const body = (await r.json()) as any;
    expect(body.issues.some((i: any) => i.issue_number === 7)).toBe(true);
    expect(Array.isArray(body.repos)).toBe(true); // no repos configured, no crash
  });

  test("bad payloads surface as errors, not crashes", async () => {
    const r = await fetch(base + "repos", {
      method: "POST",
      headers: { "x-api-key": "test-key", "content-type": "application/json" },
      body: JSON.stringify({ repo: "not-a-repo" }),
    });
    expect(r.status).toBe(500);
    const body = (await r.json()) as any;
    expect(body.error).toContain("owner/name");
  });

  test("tick returns queued without blocking on the lap", async () => {
    // no onboarded repo → the tick errors in the background and receipts it;
    // the HTTP contract is still an immediate ack
    const r = await fetch(base + "repos/ghost/tick", {
      method: "POST",
      headers: { "x-api-key": "test-key", "content-type": "application/json" },
      body: "{}",
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as any;
    expect(body.queued).toBe(true);
  });

  test("tick answers 409 while the repo's tick lock is held by a live factory process", async () => {
    // the test runner works from the checkout, so its own pid reads as a factory holder
    writeFileSync(join(dir, "tick-busy.lock"), `${process.pid}\n`);
    const r = await fetch(base + "repos/busy/tick", { method: "POST", headers: { "x-api-key": "test-key" }, body: "{}" });
    expect(r.status).toBe(409);
    const body = (await r.json()) as any;
    expect(body.queued).toBe(false);
    expect(body.skipped).toContain("already live");
  });

  test("idle-required verbs answer 409, not 500, while the repo's tick lock is held", async () => {
    const repoDir = join(dir, "repos", "busy");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(
      join(repoDir, "config.json"),
      JSON.stringify({
        repo: "acme/busy",
        models: { default: { provider: "x", model: "y" } },
        scenario: { ports: [] },
        env: { mode: "host" },
      })
    );
    writeFileSync(join(dir, "tick-busy.lock"), `${process.pid}\n`);
    try {
      for (const [route, body] of [
        ["acceptance/run", {}],
        ["security/scan", {}],
        ["scenario/test", { kind: "runtime" }],
      ] as const) {
        const r = await fetch(base + `repos/busy/${route}`, {
          method: "POST",
          headers: { "x-api-key": "test-key", "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        expect(r.status, route).toBe(409);
        expect(((await r.json()) as any).error, route).toContain("repo lock held");
      }
    } finally {
      rmSync(join(dir, "tick-busy.lock"), { force: true });
    }
  });

  test("status carries the merge queue (a queued lap is visible, not a wedge)", async () => {
    const l = new Ledger(join(dir, "factory.db"));
    const id = l.mergeQueueEnter("acme/app", 9, 3);
    l.mergeQueueSet(id, "rebasing", "main moved");
    l.db.close();
    const body = (await (await fetch(base + "status", { headers: { "x-api-key": "test-key" } })).json()) as any;
    const row = body.merge_queue.find((q: any) => q.issue_number === 9);
    expect(row).toMatchObject({ repo: "acme/app", state: "rebasing", detail: "main moved", lap_id: 3 });
  });

  test("status keeps every open merge-queue turn even behind 100 terminal rows", async () => {
    const l = new Ledger(join(dir, "factory.db"));
    const openId = l.mergeQueueEnter("acme/queue", 1, 1);
    l.mergeQueueSet(openId, "waiting");
    for (let i = 0; i < 105; i++) {
      const id = l.mergeQueueEnter("acme/queue", 100 + i, 2);
      l.mergeQueueSet(id, "merged");
    }
    l.db.close();
    const body = (await (await fetch(base + "status", { headers: { "x-api-key": "test-key" } })).json()) as any;
    const queue = body.merge_queue as any[];
    // the old open turn is not shadowed by the recent-100 window
    expect(queue.some((q) => q.issue_number === 1 && q.state === "waiting")).toBe(true);
    // the window still bounds the terminal history: the oldest rows drop out
    expect(queue.some((q) => q.issue_number === 100)).toBe(false);
    expect(queue.some((q) => q.issue_number === 204)).toBe(true);
  });

  test("models serves the live provider roster without keys", async () => {
    const r = await fetch(base + "models", { headers: { "x-api-key": "test-key" } });
    expect(r.status).toBe(200);
    const body = (await r.json()) as any;
    expect(Array.isArray(body.providers)).toBe(true);
    expect(JSON.stringify(body)).not.toContain("apiKey"); // keys never leave the VPS
  });

  test("pause/unpause write and clear the wheel flag", async () => {
    mkdirSync(join(dir, "repos", "demo"), { recursive: true });
    writeFileSync(
      join(dir, "repos", "demo", "config.json"),
      JSON.stringify({ repo: "acme/demo", slug: "demo", models: { default: { provider: "x", model: "y" } }, scenario: { ports: [] }, env: { mode: "host" } })
    );
    const on = await fetch(base + "repos/demo/pause", {
      method: "POST",
      headers: { "x-api-key": "test-key" },
    });
    expect(on.status).toBe(200);
    expect(((await on.json()) as any).paused).toBe(true);
    expect(existsSync(join(dir, "repos", "demo", "paused"))).toBe(true);
    const off = await fetch(base + "repos/demo/unpause", {
      method: "POST",
      headers: { "x-api-key": "test-key" },
    });
    expect(off.status).toBe(200);
    expect(((await off.json()) as any).paused).toBe(false);
    expect(existsSync(join(dir, "repos", "demo", "paused"))).toBe(false);
    // pause on an unknown repo is a 404, not a 500
    const ghost = await fetch(base + "repos/ghost/pause", {
      method: "POST",
      headers: { "x-api-key": "test-key" },
    });
    expect(ghost.status).toBe(404);
  });

  test("bases/bake routes validate before spending anything", async () => {
    const h = { "x-api-key": "test-key", "content-type": "application/json" };
    const bases = await fetch(base + "bases", { headers: h });
    expect(bases.status).toBe(200);
    expect(((await bases.json()) as any).bases).toEqual({});

    const noBody = await fetch(base + "base/bake", { method: "POST", headers: h, body: "{}" });
    expect(noBody.status).toBe(422);

    const instavm = await fetch(base + "base/bake", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ platform: "instavm", name: "factory-dev-instavm-r1" }),
    });
    expect(instavm.status).toBe(400);
    expect(((await instavm.json()) as any).error).toContain("InstaVM is excluded");

    const alias = await fetch(base + "base/bake", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ platform: "daytona", name: "shared-base" }),
    });
    expect(alias.status).toBe(400);
    expect(((await alias.json()) as any).error).toContain("base alias");

    const status = await fetch(base + "base/bake/daytona", { headers: h });
    expect(status.status).toBe(200);
    expect(((await status.json()) as any).status).toBeNull();

    const repo = await fetch(base + "repos/ghost/bake", { method: "POST", headers: h, body: "{}" });
    expect(repo.status).toBe(404);
    expect(((await repo.json()) as any).error).toContain("not onboarded");
  });
});

describe("factoryd onboarding design routes", () => {
  const h = { "x-api-key": "test-key", "content-type": "application/json" };
  const repoDir = join(dir, "repos", "design");
  const VALID = `# Design — Toy

## Visual direction
Calm reading workspace: clear hierarchy, whitespace, one warm accent.

## Color tokens
Background #f8fafc, surface #ffffff, text #0f172a, primary #4f46e5, accent #f59e0b, destructive #dc2626, border #e2e8f0, focus #6366f1.

## Typography
UI sans: Inter, system-ui, sans-serif; reading: Georgia, serif; mono: ui-monospace. Scale 12/14/16/20/28px; weights 400/600/700.

## Layout and spacing
Spacing 4/8/12/16/24/32px; radius 8px; max width 1120px; sidebar app shell with top nav on mobile; card borders and subtle shadow.

## Components
Buttons, inputs, cards, tables use coss via shadcn; loading skeleton, empty, error, disabled states required.

## Motion
150ms ease-out transitions; prefers-reduced-motion disables transforms.

## Responsive behavior
Breakpoints sm 640px, md 768px, lg 1024px; sidebar collapses below 640px; 360px/390px mobile has no horizontal scroll.

## Do / Don't
- Do keep visible focus rings and AA contrast.
- Don't use inline styles or raw unstyled controls.
`;

  test("setup an onboarded repo for design route tests", () => {
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(
      join(repoDir, "config.json"),
      JSON.stringify({
        repo: "acme/design",
        slug: "design",
        default_branch: "main",
        models: { default: { provider: "x", model: "y" } },
        scenario: { ports: [] },
        env: { mode: "host" },
      })
    );
  });

  test("POST /design/lint validates content without a model call", async () => {
    const ok = await fetch(base + "repos/design/design/lint", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ content: VALID }),
    });
    expect(ok.status).toBe(200);
    const okBody = (await ok.json()) as any;
    expect(okBody.pass).toBe(true);
    expect(okBody.sections.length).toBe(8);

    const bad = await fetch(base + "repos/design/design/lint", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ content: "# Design\n## Visual direction\nnope" }),
    });
    expect(bad.status).toBe(200);
    const badBody = (await bad.json()) as any;
    expect(badBody.pass).toBe(false);
    expect(badBody.issues.length).toBeGreaterThan(0);
  });

  test("POST /design validates the body shape and answers 404 for an unknown repo", async () => {
    const noBody = await fetch(base + "repos/design/design", { method: "POST", headers: h, body: "{}" });
    expect(noBody.status).toBe(422);
    expect(((await noBody.json()) as any).error).toContain("prd_text");

    const ghost = await fetch(base + "repos/ghost/design", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ prd_text: "A PRD" }),
    });
    expect(ghost.status).toBe(404);
    expect(((await ghost.json()) as any).error).toContain("not onboarded");

    const noContent = await fetch(base + "repos/design/design/lint", { method: "POST", headers: h, body: "{}" });
    expect(noContent.status).toBe(422);
  });

  test("design routes are gated by the API key and not exposed to a scoped dashboard key", async () => {
    expect((await fetch(base + "repos/design/design", { method: "POST", body: "{}" })).status).toBe(401);
    process.env.DASHBOARD_API_KEY = "dash-key-test";
    const s2 = startFactoryd({ stateDir: dir, port: 0, key: "primary-test" });
    const b2 = `http://127.0.0.1:${s2.port}/`;
    try {
      const r = await fetch(b2 + "repos/design/design", {
        method: "POST",
        headers: { "x-api-key": "dash-key-test", "content-type": "application/json" },
        body: JSON.stringify({ prd_text: "x" }),
      });
      expect(r.status).toBe(403);
    } finally {
      s2.stop(true);
      delete process.env.DASHBOARD_API_KEY;
    }
  });
});

describe("factoryd onboarding agents lint route", () => {
  const h = { "x-api-key": "test-key", "content-type": "application/json" };
  const VALID = `# Agent operating rules — Toy

## Project overview
Toy product used by the factory route tests.

## Tech stack
TypeScript on Bun and SQLite.

## Commands
\`\`\`sh
bun install
bun test
\`\`\`

## Architecture and module map
\`src\` owns behavior; entrypoints only compose.

## Conventions and patterns
Use named exports and fail closed on errors.

## Do / Don't
- Do add focused tests.
- Don't grow past the budget.
`;

  test("POST /agents/lint validates content without a model call or write", async () => {
    const ok = await fetch(base + "repos/design/agents/lint", { method: "POST", headers: h, body: JSON.stringify({ content: VALID }) });
    expect(ok.status).toBe(200);
    const okBody = (await ok.json()) as any;
    expect(okBody.pass).toBe(true);
    expect(okBody.sections.length).toBe(6);

    const bad = await fetch(base + "repos/design/agents/lint", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ content: "# Rules\n## Project overview\nnope" }),
    });
    expect(bad.status).toBe(200);
    const badBody = (await bad.json()) as any;
    expect(badBody.pass).toBe(false);
    expect(badBody.issues.length).toBeGreaterThan(0);

    const noContent = await fetch(base + "repos/design/agents/lint", { method: "POST", headers: h, body: "{}" });
    expect(noContent.status).toBe(422);
    expect(((await noContent.json()) as any).error).toContain("content");

    expect((await fetch(base + "repos/design/agents/lint", { method: "POST", body: "{}" })).status).toBe(401);
  });
});

describe("factoryd per-repo secrets routes", () => {
  const h = { "x-api-key": "test-key", "content-type": "application/json" };
  const repoDir = join(dir, "repos", "sec");

  test("setup: an onboarded repo declaring two secret names", async () => {
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(
      join(repoDir, "config.json"),
      JSON.stringify({
        repo: "acme/sec",
        slug: "sec",
        models: { default: { provider: "x", model: "y" } },
        scenario: { ports: [] },
        env: { mode: "host" },
        secrets: ["STRIPE_KEY", "RESEND_KEY"],
      })
    );
    expect(existsSync(join(repoDir, "config.json"))).toBe(true);
  });

  test("GET is key-gated and bad slugs are refused", async () => {
    expect((await fetch(base + "repos/sec/secrets")).status).toBe(401);
    const traversal = await fetch(base + "repos/..%2F..%2Fx/secrets", { headers: h });
    expect(traversal.status).toBe(400);
    expect(((await traversal.json()) as any).error).toContain("bad repo slug");
  });

  test("GET lists declared names and set/missing — never values", async () => {
    const r = await fetch(base + "repos/sec/secrets", { headers: h });
    expect(r.status).toBe(200);
    const body = (await r.json()) as any;
    expect(body.expected).toEqual(["STRIPE_KEY", "RESEND_KEY"]);
    expect(body.missing).toEqual(["STRIPE_KEY", "RESEND_KEY"]);
    expect(body.set).toEqual([]);
  });

  test("POST validates the body shape and the env-file content before writing", async () => {
    const noBody = await fetch(base + "repos/sec/secrets", { method: "POST", headers: h, body: "{}" });
    expect(noBody.status).toBe(422);
    expect(((await noBody.json()) as any).error).toContain("body must be {content:");

    const bad = await fetch(base + "repos/sec/secrets", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ content: "STRIPE_KEY=sk_live_1\nNOT A LINE\n" }),
    });
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as any).error).toContain("line 2");

    const reserved = await fetch(base + "repos/sec/secrets", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ content: "GITHUB_TOKEN=stolen\n" }),
    });
    expect(reserved.status).toBe(422);
    // nothing was half-written
    expect(existsSync(join(repoDir, "secrets.env"))).toBe(false);
  });

  test("POST writes the 600-mode file; GET then reports it — values never echo", async () => {
    const r = await fetch(base + "repos/sec/secrets", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ content: 'STRIPE_KEY="sk_live_secret"\n' }),
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as any;
    expect(body.vars).toBe(1);
    expect(body.set).toEqual(["STRIPE_KEY"]);
    expect(body.missing).toEqual(["RESEND_KEY"]);
    expect(JSON.stringify(body)).not.toContain("sk_live_secret");

    const { statSync, readFileSync } = await import("node:fs");
    const file = join(repoDir, "secrets.env");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // the validated original text is stored (re-rendering corrupts quoted
    // values — review finding), so the upload's quotes survive on disk
    expect(readFileSync(file, "utf8")).toBe('STRIPE_KEY="sk_live_secret"\n');

    const read = await fetch(base + "repos/sec/secrets", { headers: h });
    const readBody = (await read.json()) as any;
    expect(readBody.set).toEqual(["STRIPE_KEY"]);
    expect(readBody.missing).toEqual(["RESEND_KEY"]);
    expect(JSON.stringify(readBody)).not.toContain("sk_live_secret"); // the read path never carries values
  });

  test("POST {set, delete} patches names without dropping the rest or echoing values", async () => {
    const r = await fetch(base + "repos/sec/secrets", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ set: { RESEND_KEY: "re_secret" } }),
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as any;
    expect(body.changed).toEqual(["RESEND_KEY"]);
    expect(body.missing).toEqual([]);
    expect(JSON.stringify(body)).not.toContain("re_secret");

    const replace = await fetch(base + "repos/sec/secrets", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ set: { STRIPE_KEY: "sk_live_new" } }),
    });
    expect(replace.status).toBe(200);
    // the untouched RESEND_KEY line survives the patch
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(join(repoDir, "secrets.env"), "utf8")).toBe('STRIPE_KEY=sk_live_new\nRESEND_KEY=re_secret\n');

    const del = await fetch(base + "repos/sec/secrets", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ delete: ["STRIPE_KEY"] }),
    });
    expect(del.status).toBe(200);
    expect(((await del.json()) as any).deleted).toEqual(["STRIPE_KEY"]);
    expect(readFileSync(join(repoDir, "secrets.env"), "utf8")).toBe("RESEND_KEY=re_secret\n");
  });

  test("POST {set} rejects reserved names and malformed values as 422", async () => {
    const reserved = await fetch(base + "repos/sec/secrets", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ set: { GITHUB_TOKEN: "x" } }),
    });
    expect(reserved.status).toBe(422);
    const newline = await fetch(base + "repos/sec/secrets", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ set: { BAD: "a\nb" } }),
    });
    expect(newline.status).toBe(422);
  });

  test("an unknown slug is a 404, not a 500", async () => {
    const r = await fetch(base + "repos/ghost/secrets", { headers: h });
    expect(r.status).toBe(404);
    expect(((await r.json()) as any).error).toContain("not onboarded");
  });
});
