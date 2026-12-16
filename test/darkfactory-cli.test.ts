import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatDoctor, formatModels, formatStatus, paint, parseArgs, run } from "../cli/bin/dark-factory.js";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "dfcli-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const silence = () => ({ out: () => {}, err: () => {} });

describe("parseArgs", () => {
  test("splits positionals, value flags and boolean flags", () => {
    const a = parseArgs(["scenario", "app", "runtime", "--file", "s.json", "--lint", "--branch", "dev"]);
    expect(a._).toEqual(["scenario", "app", "runtime"]);
    expect(a.file).toBe("s.json");
    expect(a.lint).toBe(true);
    expect(a.branch).toBe("dev");
  });
  test("kebab flags normalize and unknown flags error", () => {
    expect(parseArgs(["backlog", "app", "--prd-file", "PRD.md", "--max", "10"]).max).toBe("10");
    expect(parseArgs(["design", "app", "--prd-file", "PRD.md", "--notes", "warm, calm", "--out", "DESIGN.md"]).notes).toBe("warm, calm");
    expect((parseArgs(["design", "app", "--lint", "--file", "DESIGN.md"]) as any).lint).toBe(true);
    expect((parseArgs(["status", "--raw"]) as any).raw).toBe(true);
    expect(parseArgs(["status", "--wat"])?.error).toContain("unknown flag");
  });
  test("acceptance --status is a boolean flag (it was missing from BOOL_FLAGS — the parser rejected the documented read path)", () => {
    expect((parseArgs(["acceptance", "app", "--status"]) as any).status).toBe(true);
  });
  test("a value flag at the end errors instead of reading undefined", () => {
    expect(parseArgs(["logs", "--repo"])?.error).toContain("needs a value");
  });
});

describe("run (verbs over a mocked API)", () => {
  test("acceptance SLUG --status reads the stored verdicts (flag → cmdAcceptance read path, end to end)", async () => {
    const out: string[] = [];
    const calls: string[] = [];
    const api = async (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      return {
        status: 200,
        body: {
          repos: [
            {
              slug: "app",
              acceptance: {
                prd_stored: true,
                gen: 2,
                last: { status: "pass", at: "2026-11-15T10:00:00Z" },
                last_security: { status: "pass", at: "2026-11-15T10:05:00Z", summary: "0 findings above medium" },
              },
            },
          ],
        },
      };
    };
    const code = await run(["acceptance", "app", "--status"], { ...silence(), out: (s) => out.push(String(s)), api });
    expect(code).toBe(0);
    expect(calls).toEqual(["GET /status"]);
    const text = out.join("");
    expect(text).toContain("prd stored: yes · generation 2");
    expect(text).toContain("walk verdict: pass at 2026-11-15T10:00:00Z");
    expect(text).toContain("security verdict: pass at 2026-11-15T10:05:00Z — 0 findings above medium");
  });

  test("no verb prints usage and exits 2; help exits 0; unknown verb exits 2", async () => {
    const out: string[] = [];
    expect(await run([], { ...silence(), out: (s) => out.push(String(s)) })).toBe(2);
    expect(await run(["help"], silence())).toBe(0);
    expect(await run(["wat"], silence())).toBe(2);
    expect(out.join("").startsWith("dark-factory — drive a pi-dark-factory")).toBe(true);
  });

  test("status without any connection setup exits 1 with the setup hint", async () => {
    const saved = { u: process.env.DARK_FACTORY_URL, k: process.env.DARK_FACTORY_API_KEY };
    delete process.env.DARK_FACTORY_URL;
    delete process.env.DARK_FACTORY_API_KEY;
    try {
      const err: string[] = [];
      const code = await run(["status"], { home: tmp(), err: (s) => err.push(String(s)) });
      expect(code).toBe(1);
      expect(err.join("")).toContain("dark-factory setup");
    } finally {
      if (saved.u) process.env.DARK_FACTORY_URL = saved.u;
      if (saved.k) process.env.DARK_FACTORY_API_KEY = saved.k;
    }
  });

  test("env vars alone are a working config (no file)", async () => {
    const calls: any[] = [];
    process.env.DARK_FACTORY_URL = "https://factory.example";
    process.env.DARK_FACTORY_API_KEY = "envkey";
    const code = await run(["logs", "--repo", "app", "--tail", "5"], {
      ...silence(),
      fetchImpl: async (url: any, init: any) => {
        calls.push({ url: String(url), init });
        return new Response(JSON.stringify({ lines: ["l1", "l2"] }), { status: 200 });
      },
    });
    expect(code).toBe(0);
    expect(calls[0].url).toBe("https://factory.example/logs?slug=app&tail=5");
    expect(calls[0].init.headers["X-Api-Key"]).toBe("envkey");
  });

  test("setup warns about a cleartext key only for a non-local http:// URL, and always stores the config", async () => {
    const cases: [string, boolean][] = [
      ["http://localhost:8077", false],
      ["http://127.0.0.1:8077", false],
      ["http://[::1]:8077", false],
      ["http://factory.localhost:8077", false],
      ["http://factory.example", true],
      ["https://factory.example", false],
    ];
    for (const [url, warns] of cases) {
      const home = tmp();
      const err: string[] = [];
      expect(await run(["setup", url, "k-123"], { home, out: () => {}, err: (s) => err.push(String(s)) })).toBe(0);
      expect(JSON.parse(readFileSync(join(home, ".dark-factory", "config.json"), "utf8")).url).toBe(url);
      expect(err.join("").includes("cleartext")).toBe(warns);
    }
  });

  test("setup writes the config file, where reads it back masked", async () => {
    const home = tmp();
    const out: string[] = [];
    expect(await run(["setup", "https://factory.example/", "abcd-secret"], { home, out: (s) => out.push(String(s)) })).toBe(0);
    const cfgPath = join(home, ".dark-factory", "config.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    expect(cfg.url).toBe("https://factory.example"); // trailing slash stripped
    expect(cfg.key).toBe("abcd-secret");
    const w: string[] = [];
    const saved = { u: process.env.DARK_FACTORY_URL, k: process.env.DARK_FACTORY_API_KEY };
    delete process.env.DARK_FACTORY_URL;
    delete process.env.DARK_FACTORY_API_KEY;
    try {
      await run(["where"], { home, out: (s) => w.push(String(s)) });
    } finally {
      if (saved.u) process.env.DARK_FACTORY_URL = saved.u;
      if (saved.k) process.env.DARK_FACTORY_API_KEY = saved.k;
    }
    expect(w.join("")).toContain("https://factory.example");
    expect(w.join("")).toContain("abcd…");
    expect(w.join("")).not.toContain("abcd-secret");
  });

  test("doctor chains the open health read and the keyed status read", async () => {
    const calls: any[] = [];
    process.env.DARK_FACTORY_URL = "https://factory.example";
    process.env.DARK_FACTORY_API_KEY = "k";
    const out: string[] = [];
    const code = await run(["doctor"], {
      out: (s) => out.push(String(s)),
      err: () => {},
      fetchImpl: async (url: any, init: any) => {
        calls.push({ url: String(url), init });
        if (String(url).endsWith("/health"))
          return new Response(
            JSON.stringify({ ok: true, service: "pi-dark-factory", version: "9", web_tools: { extension_on_host: true, key_set: true }, laptop_key_set: true, shared_base: { snapshot: "factory-base-r3", bakedAt: "2026-10-29T00:00:00Z", template: "t" } }),
            { status: 200 }
          );
        return new Response(JSON.stringify({ repos: [{ slug: "app", repo: "o/app", chain: 0, in_flight: 0 }] }), { status: 200 });
      },
    });
    expect(code).toBe(0);
    expect(calls.length).toBe(2);
    expect(calls[0].init.headers["X-Api-Key"]).toBeUndefined(); // /health is open
    expect(calls[1].init.headers["X-Api-Key"]).toBe("k");
    expect(out.join("")).toContain("factoryd: pi-dark-factory v9 — reachable");
    expect(out.join("")).toContain("auth OK — 1 repo(s) onboarded");
    expect(out.join("")).toContain("factory-base-r3");
  });

  test("HTTP errors die with method, path and code", async () => {
    process.env.DARK_FACTORY_URL = "https://factory.example";
    process.env.DARK_FACTORY_API_KEY = "k";
    const err: string[] = [];
    const code = await run(["status"], {
      out: () => {},
      err: (s) => err.push(String(s)),
      fetchImpl: async () => new Response(JSON.stringify({ error: "nope" }), { status: 500 }),
    });
    expect(code).toBe(1);
    expect(err.join("")).toContain("GET /status -> HTTP 500: nope");
  });

  test("a 409 tick skip dies with the settle hint", async () => {
    process.env.DARK_FACTORY_URL = "https://factory.example";
    process.env.DARK_FACTORY_API_KEY = "k";
    const err: string[] = [];
    const code = await run(["tick", "app"], {
      out: () => {},
      err: (s) => err.push(String(s)),
      fetchImpl: async () => new Response(JSON.stringify({ queued: false, skipped: "busy" }), { status: 409 }),
    });
    expect(code).toBe(1);
    expect(err.join("")).toContain("tick SKIPPED: busy");
  });

  test("an unblock refusal exits 1 without throwing", async () => {
    process.env.DARK_FACTORY_URL = "https://factory.example";
    process.env.DARK_FACTORY_API_KEY = "k";
    const out: string[] = [];
    const code = await run(["unblock", "app", "7"], {
      out: (s) => out.push(String(s)),
      err: () => {},
      fetchImpl: async () => new Response(JSON.stringify({ refused: "in_progress", note: "lap alive" }), { status: 409 }),
    });
    expect(code).toBe(1);
    expect(out.join("")).toContain("REFUSED (in_progress): lap alive");
  });

  test("scenario --test maps the verdict to the exit code", async () => {
    process.env.DARK_FACTORY_URL = "https://factory.example";
    process.env.DARK_FACTORY_API_KEY = "k";
    const out: string[] = [];
    const ok = await run(["scenario", "app", "runtime", "--test", "--branch", "dev"], {
      out: (s) => out.push(String(s)),
      err: () => {},
      fetchImpl: async () =>
        new Response(JSON.stringify({ branch: "dev", machine: "pdf-app-i7-g1", result: { results: [{ id: "p1", pass: true, detail: "fine" }], pass: true } }), { status: 200 }),
    });
    expect(ok).toBe(0);
    expect(out.join("")).toContain("scenario runtime TEST vs dev (machine pdf-app-i7-g1)");
    expect(out.join("")).toContain("[ok ] p1");
    expect(out.join("")).toContain("VERDICT: ALL GREEN");
    const fail = await run(["scenario", "app", "runtime", "--test"], {
      out: () => {},
      err: () => {},
      fetchImpl: async () => new Response(JSON.stringify({ branch: "main", result: { results: [], pass: false } }), { status: 200 }),
    });
    expect(fail).toBe(1);
    // a non-instabox machine mode has no machine-backed bench: say so instead
    // of silently running the product on the VPS
    const boxd: string[] = [];
    const boxdCode = await run(["scenario", "app", "runtime", "--test"], {
      out: (s) => boxd.push(String(s)),
      err: () => {},
      fetchImpl: async () =>
        new Response(JSON.stringify({ branch: "main", mode: "boxd", result: { results: [], pass: true } }), { status: 200 }),
    });
    expect(boxdCode).toBe(0);
    expect(boxd.join("")).toContain("(boxd VPS worktree)");
    expect(boxd.join("")).toContain("note: boxd has no machine-backed bench");
  });

  test("config --json must parse before anything is sent", async () => {
    process.env.DARK_FACTORY_URL = "https://factory.example";
    process.env.DARK_FACTORY_API_KEY = "k";
    const err: string[] = [];
    const code = await run(["config", "app", "--json", "{models: broken"], {
      out: () => {},
      err: (s) => err.push(String(s)),
      fetchImpl: async () => new Response("{}", { status: 200 }),
    });
    expect(code).toBe(1);
    expect(err.join("")).toContain("--json is not valid JSON");
  });

  test("a config write that switches to a machine mode warns when the dev base is missing", async () => {
    const out: string[] = [];
    const calls: string[] = [];
    const api = async (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      if (method === "POST")
        return { status: 200, body: { config_path: "/x/config.json", config: { env: { mode: "daytona" } } } };
      return { status: 200, body: { bases: {}, jobs: [] } };
    };
    const code = await run(["config", "app", "--json", '{"env":{"mode":"daytona"}}'], {
      ...silence(),
      out: (s) => out.push(String(s)),
      api,
    });
    expect(code).toBe(0);
    expect(calls).toEqual(["POST /repos/app/config", "GET /bases"]);
    expect(out.join("")).toContain("base ensure --platform daytona --yes --wait");
  });

  test("session without --follow streams lines and ends clean", async () => {
    process.env.DARK_FACTORY_URL = "https://factory.example";
    process.env.DARK_FACTORY_API_KEY = "k";
    const out: string[] = [];
    const body = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("hello\nwor"));
        c.enqueue(new TextEncoder().encode("ld\n"));
        c.close();
      },
    });
    const code = await run(["session", "app"], {
      out: (s) => out.push(String(s)),
      err: () => {},
      rawFetch: async () => new Response(body, { status: 200 }),
      fetchImpl: async () => new Response("{}", { status: 200 }),
    });
    expect(code).toBe(0);
    expect(out.join("")).toContain("hello");
    expect(out.join("")).toContain("world");
  });
});

describe("n8n-style ergonomics (per-verb help, inline flags, --format json)", () => {
  test("every verb takes --help and prints its own usage without connecting", async () => {
    const out: string[] = [];
    expect(await run(["unblock", "--help"], { out: (s) => out.push(String(s)) })).toBe(0);
    expect(out.join("")).toContain("unblock SLUG ISSUE");
    expect(await run(["session", "-h"], { out: (s) => out.push(String(s)) })).toBe(0);
    expect(out.join("")).toContain("auto-reconnects 5s after drops");
    expect(await run(["scenario", "--help"], { out: (s) => out.push(String(s)) })).toBe(0);
    expect(out.join("")).toContain("ALWAYS lint before writing");
  });

  test("inline --url/--key beat env vars (flags > env > file)", async () => {
    const saved = { u: process.env.DARK_FACTORY_URL, k: process.env.DARK_FACTORY_API_KEY };
    process.env.DARK_FACTORY_URL = "https://env.example";
    process.env.DARK_FACTORY_API_KEY = "envkey";
    const calls: any[] = [];
    try {
      const code = await run(["status", "--url", "https://flag.example", "--key", "flagkey"], {
        ...silence(),
        fetchImpl: async (url: any, init: any) => {
          calls.push({ url: String(url), init });
          return new Response(JSON.stringify({ repos: [] }), { status: 200 });
        },
      });
      expect(code).toBe(0);
      expect(calls[0].url.startsWith("https://flag.example/status")).toBe(true);
      expect(calls[0].init.headers["X-Api-Key"]).toBe("flagkey");
    } finally {
      if (saved.u) process.env.DARK_FACTORY_URL = saved.u;
      else delete process.env.DARK_FACTORY_URL;
      if (saved.k) process.env.DARK_FACTORY_API_KEY = saved.k;
      else delete process.env.DARK_FACTORY_API_KEY;
    }
  });

  test("--format json gives machine-readable status/logs/models/doctor output", async () => {
    process.env.DARK_FACTORY_URL = "https://factory.example";
    process.env.DARK_FACTORY_API_KEY = "k";
    const out: string[] = [];
    await run(["status", "--format", "json"], {
      out: (s) => out.push(String(s)),
      err: () => {},
      fetchImpl: async () => new Response(JSON.stringify({ repos: [{ slug: "app", chain: 0 }] }), { status: 200 }),
    });
    const parsed = JSON.parse(out.join("").split("\n").filter((l) => l.trim())[0] ? out.join("") : "{}");
    expect(parsed.repos[0].slug).toBe("app"); // the raw body, not the rendered table
  });
});

describe("published-artifact traps (npm bin entry)", () => {
  test("the CLI runs through an npm-style SYMLINKED bin, not just `node <path>`", async () => {
    // npm installs global bins as symlinks; a naive isMain compares the
    // symlink argv against the resolved import URL and the bin exits
    // silently (the 0.1.0 published artifact did exactly that)
    const d = tmp();
    const link = join(d, "df-bin-link");
    symlinkSync(join(import.meta.dir, "..", "cli", "bin", "dark-factory.js"), link);
    const proc = Bun.spawnSync(["node", link, "unblock", "--help"]);
    expect(proc.exitCode).toBe(0); // bare --help is exit-2 usage; verb help is success
    expect(proc.stdout.toString()).toContain("unblock SLUG ISSUE");
  });
});

describe("readability (TTY paint)", () => {
  test("plain text carries no ANSI by default; painted output does", () => {
    const body = { repos: [], issues: [{ issue_number: 7, repo: "o/app", state: "merged", attempts: 1 }], laps: [], stages: [] };
    expect(formatStatus(body)).not.toContain("\x1b[");
    const painted = formatStatus(body, paint(true));
    expect(painted).toContain("\x1b[1;36m── ledger");
    expect(painted).toContain("\x1b[32m"); // merged state green
    expect(painted).toContain("none blocked");
  });

  test("doctor paints checkmarks and base lines stay greppable unpainted", () => {
    const h = { service: "pi-dark-factory", version: "9", web_tools: { extension_on_host: true, key_set: true }, shared_base: {} };
    const st = { repos: [] };
    expect(formatDoctor(h, st, paint(true))).toContain("\x1b[32m✔");
    expect(formatDoctor(h, st)).toContain("✔ factoryd: pi-dark-factory v9 — reachable");
    expect(formatDoctor(h, st)).not.toContain("\x1b[");
  });

  test("doctor reports the scheduler mode, slot usage and an open merge queue", () => {
    const h = {
      service: "pi-dark-factory",
      version: "9",
      web_tools: { extension_on_host: true, key_set: true },
      shared_base: {},
      scheduler_minutes: 15,
      pools: [{ pool: "boxd", cap: 10, used: 2, waiting: 1, parked: 0 }],
    };
    const st = {
      repos: [],
      merge_queue: [{ repo: "o/app", issue_number: 7, lap_id: 1, state: "waiting", detail: null, entered_at: "", updated_at: "" }],
    };
    const s = formatDoctor(h, st);
    expect(s).toContain("scheduler: daemon, every 15 min");
    expect(s).toContain("machine slots: boxd 2/10 (+1 waiting)");
    expect(s).toContain("merge queue: 1 open — o/app#7 waiting");
    const noDaemon = formatDoctor({ ...h, scheduler_minutes: null, pools: [] }, { repos: [] });
    expect(noDaemon).toContain("scheduler: daemon scheduler off");
    expect(noDaemon).toContain("not verifiable from here");
  });
});

describe("formatters", () => {
  test("status renders the ledger/laps/stages sections", () => {
    const s = formatStatus({
      repos: [{ slug: "app", repo: "o/app", chain: -1, in_flight: 1 }],
      issues: [{ issue_number: 7, repo: "o/app", state: "in_progress", attempts: 2, pr: 9, last_error: "boom" }],
      laps: [{ id: 3, repo: "o/app", issue_number: 7, outcome: "merged", detail: "ok" }],
      stages: [{ id: 11, stage: "implement", attempt: 1, model: "m", exit: "ok", input_tokens: 10, output_tokens: 5 }],
      worktrees: ["/wt"],
    });
    expect(s).toContain("app (o/app) — chain: unknown (GitHub probe >5s) · in flight: 1");
    expect(s).toContain("#7 o/app [in_progress] attempts=2 PR#9 — boom");
    expect(s).toContain("#11 implement a1 m ok tok=10/5");
  });

  test("status renders the merge queue, machine slots and per-repo readiness", () => {
    const s = formatStatus({
      repos: [
        {
          slug: "app",
          repo: "o/app",
          chain: 2,
          in_flight: 0,
          acceptance: { prd_stored: true, gen: 3, last: { status: "pass", at: "x" }, last_security: { status: "pass", at: "y" } },
          secrets: { path: "", expected: ["K"], set: [], missing: ["K"] },
        },
      ],
      issues: [],
      laps: [],
      stages: [],
      worktrees: [],
      merge_queue: [{ repo: "o/app", issue_number: 7, lap_id: 3, state: "rebasing", detail: "main moved", entered_at: "", updated_at: "" }],
      pools: [{ pool: "boxd", cap: 10, used: 2, waiting: 1, parked: 0 }],
    });
    expect(s).toContain("merge queue");
    expect(s).toContain("o/app #7 rebasing — main moved (lap 3)");
    expect(s).toContain("machine slots");
    expect(s).toContain("boxd: 2/10 used · 1 waiting");
    expect(s).toContain("prd stored · gen 3 · walk pass · security pass");
    expect(s).toContain("missing secrets: K");
  });

  test("models renders thinking support and the roster warning", () => {
    const s = formatModels({
      providers: [{ name: "acme", api: "openai-completions", baseUrl: "https://x", models: [{ id: "m1", reasoning: true, contextWindow: 128000, thinking: { supported: ["low", "high"], unsupported: ["max"] } }] }],
    });
    expect(s).toContain("acme · openai-completions · https://x");
    expect(s).toContain("reasoning=yes · ctx=128000 · thinking: low,high (NOT: max)");
  });
});

describe("run (base + bake verbs)", () => {
  const bases = () => ({
    bases: {
      "shared-base": {
        platforms: {
          instabox: { snapshot: "factory-dev-instabox-r1" },
          daytona: { snapshot: "factory-dev-daytona-r1", bakedAt: "2026-11-24T00:00:00Z" },
        },
        contents: "node/python/go + e2e + penthera",
      },
    },
    jobs: [{ platform: "e2b", name: "factory-dev-e2b-r1", state: "running", started_at: "2026-11-24T01:00:00Z" }],
  });

  test("base list renders per-platform snapshots and live jobs", async () => {
    const out: string[] = [];
    const calls: string[] = [];
    const api = async (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      return { status: 200, body: bases() };
    };
    const code = await run(["base", "list"], { ...silence(), out: (s) => out.push(String(s)), api });
    expect(code).toBe(0);
    expect(calls).toEqual(["GET /bases"]);
    const text = out.join("");
    expect(text).toContain("instabox: factory-dev-instabox-r1");
    expect(text).toContain("daytona: factory-dev-daytona-r1");
    expect(text).toContain("baking e2b: factory-dev-e2b-r1");
  });

  test("base ensure is a no-op when shared-base already maps the platform", async () => {
    const out: string[] = [];
    const calls: string[] = [];
    const api = async (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      return { status: 200, body: bases() };
    };
    const code = await run(["base", "ensure", "--platform", "daytona"], { ...silence(), out: (s) => out.push(String(s)), api });
    expect(code).toBe(0);
    expect(calls).toEqual(["GET /bases"]);
    expect(out.join("")).toContain("nothing to bake");
  });

  test("base ensure honors --alias", async () => {
    const out: string[] = [];
    const calls: string[] = [];
    const api = async (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      return {
        status: 200,
        body: { bases: { "godot-base": { platforms: { instabox: { snapshot: "factory-godot-r1" } } } }, jobs: [] },
      };
    };
    const code = await run(["base", "ensure", "--platform", "instabox", "--alias", "godot-base"], {
      ...silence(),
      out: (s) => out.push(String(s)),
      api,
    });
    expect(code).toBe(0);
    expect(calls).toEqual(["GET /bases"]);
    expect(out.join("")).toContain("godot-base already resolves instabox");
  });

  test("base ensure without --yes explains and exits 1; it never spends silently", async () => {
    const out: string[] = [];
    const calls: string[] = [];
    const api = async (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      return { status: 200, body: { bases: {}, jobs: [] } };
    };
    const code = await run(["base", "ensure", "--platform", "e2b"], { ...silence(), out: (s) => out.push(String(s)), api });
    expect(code).toBe(1);
    expect(calls).toEqual(["GET /bases"]);
    expect(out.join("")).toContain("--yes");
    expect(out.join("")).toContain("factory-dev-e2b-r1");
  });

  test("base bake starts a detached job and --wait follows it", async () => {
    const out: string[] = [];
    const calls: string[] = [];
    const api = async (method: string, path: string, body: any) => {
      calls.push(`${method} ${path}${body ? " " + JSON.stringify(body) : ""}`);
      if (method === "POST") return { status: 202, body: { started: true, status: { state: "running" } } };
      return { status: 200, body: { status: { state: "done", snapshot: "factory-dev-e2b-r1" } } };
    };
    const code = await run(["base", "bake", "--platform", "e2b", "--name", "factory-dev-e2b-r1", "--wait"], {
      ...silence(),
      out: (s) => out.push(String(s)),
      api,
    });
    expect(code).toBe(0);
    expect(calls[0]).toContain("POST /base/bake");
    expect(calls[0]).toContain('"platform":"e2b"');
    expect(calls[1]).toBe("GET /base/bake/e2b");
    expect(out.join("")).toContain("snapshot factory-dev-e2b-r1");
  });

  test("bake SLUG starts a repo bake and --wait polls the repo status", async () => {
    const out: string[] = [];
    const calls: string[] = [];
    const api = async (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      if (method === "POST") return { status: 202, body: { started: true, status: { state: "running" } } };
      return { status: 200, body: { status: { state: "done", snapshot: "app-base" } } };
    };
    const code = await run(["bake", "app", "--wait"], { ...silence(), out: (s) => out.push(String(s)), api });
    expect(code).toBe(0);
    expect(calls).toEqual(["POST /repos/app/bake", "GET /repos/app/bake"]);
    expect(out.join("")).toContain("snapshot app-base");
  });

  test("a 409 answers with the live-job reason, not a second bake", async () => {
    const err: string[] = [];
    const api = async () => ({ status: 409, body: { started: false, reason: "a base bake for daytona is already live (pid 42)" } });
    const code = await run(["base", "bake", "--platform", "daytona", "--name", "factory-dev-daytona-r2"], {
      ...silence(),
      err: (s) => err.push(String(s)),
      api,
    });
    expect(code).toBe(1);
    expect(err.join("")).toContain("already live");
  });
});

describe("secrets verb (per-repo product credentials)", () => {
  test("reads names + set/missing — values are never part of the output", async () => {
    const out: string[] = [];
    const calls: string[] = [];
    const api = async (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      return {
        status: 200,
        body: { slug: "app", path: "/s/repos/app/secrets.env", expected: ["STRIPE_KEY", "RESEND_KEY"], set: ["STRIPE_KEY"], missing: ["RESEND_KEY"] },
      };
    };
    const code = await run(["secrets", "app"], { ...silence(), out: (s) => out.push(String(s)), api });
    expect(code).toBe(0);
    expect(calls).toEqual(["GET /repos/app/secrets"]);
    const text = out.join("");
    expect(text).toContain("expected: STRIPE_KEY, RESEND_KEY");
    expect(text).toContain("set: STRIPE_KEY");
    expect(text).toContain("missing: RESEND_KEY");
    expect(text).toContain("values never leave the server");
  });

  test("--file ships the local file's text as the request body and reports counts only", async () => {
    const out: string[] = [];
    const calls: string[] = [];
    let sent: any = null;
    const file = join(tmp(), "prod.env");
    writeFileSync(file, "STRIPE_KEY=sk_live_local\n");
    const api = async (method: string, path: string, body: any) => {
      calls.push(`${method} ${path}`);
      sent = body;
      return { status: 200, body: { ok: true, path: "/s/repos/app/secrets.env", vars: 1, set: ["STRIPE_KEY"], missing: ["RESEND_KEY"] } };
    };
    const code = await run(["secrets", "app", "--file", file], { ...silence(), out: (s) => out.push(String(s)), api });
    expect(code).toBe(0);
    expect(calls).toEqual(["POST /repos/app/secrets"]);
    expect(sent.content).toBe("STRIPE_KEY=sk_live_local\n");
    const text = out.join("");
    expect(text).toContain("1 vars");
    expect(text).toContain("declared but still missing: RESEND_KEY");
    expect(text).not.toContain("sk_live_local"); // the write path prints counts, never values
  });

  test("a missing local file fails before any request", async () => {
    let called = false;
    const err: string[] = [];
    const api = async () => {
      called = true;
      return { status: 200, body: {} };
    };
    expect(await run(["secrets", "app", "--file", "/nope/missing.env"], { ...silence(), err: (s) => err.push(String(s)), api })).toBe(1);
    expect(called).toBe(false);
    expect(err.join("")).toContain("secrets file not found");
  });

  test("--help needs no connection", async () => {
    const out: string[] = [];
    expect(await run(["secrets", "--help"], { ...silence(), out: (s) => out.push(String(s)) })).toBe(0);
    expect(out.join("")).toContain("dark-factory config SLUG --json");
  });
});

describe("design verb (onboarding DESIGN.md baseline)", () => {
  test("drafts from the PRD, sends notes, and writes --out locally", async () => {
    const out: string[] = [];
    const calls: string[] = [];
    let sent: any = null;
    const prdFile = join(tmp(), "PRD.md");
    const outFile = join(tmp(), "DESIGN.md");
    writeFileSync(prdFile, "# PRD\n\nA calm reading app.\n");
    const content = "# Design — Reader\n\n## Visual direction\nCalm.\n";
    const api = async (method: string, path: string, body: any) => {
      calls.push(`${method} ${path}`);
      sent = body;
      return {
        status: 200,
        body: {
          slug: "app",
          content,
          chars: content.length,
          attempts: 1,
          valid: true,
          sections: ["Visual direction"],
          warnings: ["config ui.enabled=false — the gate ignores DESIGN.md"],
        },
      };
    };
    const code = await run(["design", "app", "--prd-file", prdFile, "--notes", "warm, dark mode", "--out", outFile], {
      ...silence(),
      out: (s) => out.push(String(s)),
      api,
    });
    expect(code).toBe(0);
    expect(calls).toEqual(["POST /repos/app/design"]);
    expect(sent.prd_text).toContain("A calm reading app");
    expect(sent.notes).toBe("warm, dark mode");
    expect(readFileSync(outFile, "utf8")).toBe(content);
    expect(out.join("")).toContain("wrote " + outFile);
    expect(out.join("")).toContain("1 attempt(s)");
    expect(out.join("")).toContain("warn: config ui.enabled=false");
  });

  test("prints the markdown draft when --out is not given", async () => {
    const out: string[] = [];
    const prdFile = join(tmp(), "PRD.md");
    writeFileSync(prdFile, "PRD text");
    const content = "# Design — Reader\n\n## Color tokens\n#f8fafc #4f46e5";
    const api = async () => ({
      status: 200,
      body: { slug: "app", content, chars: content.length, attempts: 2, valid: true, sections: ["Color tokens"] },
    });
    const code = await run(["design", "app", "--prd-file", prdFile], { ...silence(), out: (s) => out.push(String(s)), api });
    expect(code).toBe(0);
    expect(out.join("")).toContain(content);
  });

  test("--lint validates a local DESIGN.md and maps the verdict to the exit code", async () => {
    const file = join(tmp(), "DESIGN.md");
    writeFileSync(file, "# Design — X\n");
    const calls: string[] = [];
    let sent: any = null;
    const okApi = async (method: string, path: string, body: any) => {
      calls.push(`${method} ${path}`);
      sent = body;
      return { status: 200, body: { pass: true, issues: [], sections: ["Visual direction"], chars: 14 } };
    };
    const out: string[] = [];
    const ok = await run(["design", "app", "--lint", "--file", file], { ...silence(), out: (s) => out.push(String(s)), api: okApi });
    expect(ok).toBe(0);
    expect(calls).toEqual(["POST /repos/app/design/lint"]);
    expect(sent.content).toBe("# Design — X\n");
    expect(out.join("")).toContain("DESIGN.md valid");

    const badApi = async () => ({
      status: 200,
      body: { pass: false, issues: ["DESIGN.md is missing the Color tokens section"], sections: [], chars: 14 },
    });
    const badOut: string[] = [];
    const bad = await run(["design", "app", "--lint", "--file", file], { ...silence(), out: (s) => badOut.push(String(s)), api: badApi });
    expect(bad).toBe(1);
    expect(badOut.join("")).toContain("DESIGN.md invalid");
    expect(badOut.join("")).toContain("Color tokens");
  });

  test("missing arguments fail before any request", async () => {
    let called = false;
    const api = async () => {
      called = true;
      return { status: 200, body: {} };
    };
    const err: string[] = [];
    expect(await run(["design", "app"], { ...silence(), err: (s) => err.push(String(s)), api })).toBe(1);
    expect(err.join("")).toContain("--prd-file is required");
    expect(await run(["design", "app", "--lint"], { ...silence(), err: (s) => err.push(String(s)), api })).toBe(1);
    expect(err.join("")).toContain("--file is required");
    expect(called).toBe(false);
  });

  test("--help needs no connection and documents both modes", async () => {
    const out: string[] = [];
    expect(await run(["design", "--help"], { ...silence(), out: (s) => out.push(String(s)) })).toBe(0);
    expect(out.join("")).toContain("design SLUG --prd-file F");
    expect(out.join("")).toContain("--lint --file F");
  });
});

describe("agents verb (onboarding AGENTS.md lint)", () => {
  test("--lint validates a local AGENTS.md and maps the verdict to the exit code", async () => {
    const file = join(tmp(), "AGENTS.md");
    writeFileSync(file, "# Agent rules\n");
    const calls: string[] = [];
    let sent: any = null;
    const okApi = async (method: string, path: string, body: any) => {
      calls.push(`${method} ${path}`);
      sent = body;
      return { status: 200, body: { pass: true, issues: [], sections: ["Project overview"], chars: 14 } };
    };
    const out: string[] = [];
    const ok = await run(["agents", "app", "--lint", "--file", file], { ...silence(), out: (s) => out.push(String(s)), api: okApi });
    expect(ok).toBe(0);
    expect(calls).toEqual(["POST /repos/app/agents/lint"]);
    expect(sent.content).toBe("# Agent rules\n");
    expect(out.join("")).toContain("AGENTS.md valid");

    const badApi = async () => ({
      status: 200,
      body: { pass: false, issues: ["AGENTS.md is missing the Commands section"], sections: [], chars: 14 },
    });
    const badOut: string[] = [];
    const bad = await run(["agents", "app", "--lint", "--file", file], { ...silence(), out: (s) => badOut.push(String(s)), api: badApi });
    expect(bad).toBe(1);
    expect(badOut.join("")).toContain("AGENTS.md invalid");
    expect(badOut.join("")).toContain("Commands");
  });

  test("missing arguments fail before any request", async () => {
    let called = false;
    const api = async () => {
      called = true;
      return { status: 200, body: {} };
    };
    const err: string[] = [];
    expect(await run(["agents", "app"], { ...silence(), err: (s) => err.push(String(s)), api })).toBe(1);
    expect(err.join("")).toContain("--lint --file F");
    expect(await run(["agents", "app", "--lint"], { ...silence(), err: (s) => err.push(String(s)), api })).toBe(1);
    expect(err.join("")).toContain("--file is required");
    expect(called).toBe(false);
  });

  test("--help needs no connection and documents the verb", async () => {
    const out: string[] = [];
    expect(await run(["agents", "--help"], { ...silence(), out: (s) => out.push(String(s)) })).toBe(0);
    expect(out.join("")).toContain("agents SLUG --lint --file F");
  });
});
