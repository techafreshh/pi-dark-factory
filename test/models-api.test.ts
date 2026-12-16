import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startFactoryd } from "../src/factoryd";
import { resetModelDetectionCache } from "../src/models-admin";

const realModelsEnv = process.env.PDF_MODELS_JSON;
const realBinary = process.env.PDF_PI_BINARY;
const realCatalogUrl = process.env.PDF_MODELS_CATALOG_URL;
const home = mkdtempSync(join(tmpdir(), "pdfmodelsapi-"));
const state = mkdtempSync(join(tmpdir(), "pdfmodelsapi-state-"));
const modelsPath = join(home, ".pi", "agent", "models.json");
let srv: ReturnType<typeof startFactoryd>;
let catalogSrv: ReturnType<typeof Bun.serve>;
let base = "";

const H = { "x-api-key": "test-key", "content-type": "application/json" };

beforeAll(() => {
  mkdirSync(dirname(modelsPath), { recursive: true });
  writeFileSync(
    modelsPath,
    JSON.stringify({
      providers: {
        river: {
          name: "River",
          baseUrl: "https://api.river.ai/v1",
          api: "openai-completions",
          apiKey: "SECRET-RIVER",
          models: [{ id: "glm-flash", contextWindow: 131072, maxTokens: 65536 }],
        },
        meta: {
          name: "Meta",
          baseUrl: "https://api.meta.ai/v1",
          api: "openai-responses",
          apiKey: "$META_KEY",
          models: [{ id: "muse-1" }],
        },
      },
    })
  );
  writeFileSync(
    join(dirname(modelsPath), "auth.json"),
    JSON.stringify({ "acme-auth": { type: "api_key", key: "SENTINEL-AUTHJSON-CRED" } })
  );
  process.env.PDF_MODELS_JSON = modelsPath;
  // a fake pi: the smoke runner must spawn a real binary and parse its stream
  const fakePi = join(home, "fake-pi");
  writeFileSync(
    fakePi,
    [
      "#!/usr/bin/env python3",
      "import sys, json",
      "if '--list-models' in sys.argv:",
      "    print('provider           model                           context  max-out  thinking  images')",
      "    print('openai             gpt-test                        128K     16.4K    no        no    ')",
      "    sys.exit(0)",
      "sys.stdin.read()",
      "print(json.dumps({'type': 'message_end', 'message': {'role': 'assistant', 'content': [{'type': 'text', 'text': 'OK'}], 'usage': {'input': 1, 'output': 1, 'cost': 0.0001}}}), flush=True)",
    ].join("\n")
  );
  chmodSync(fakePi, 0o755);
  process.env.PDF_PI_BINARY = fakePi;
  // a local models.dev-shaped catalog: detection must not hit the network in
  // tests, and the route reads PDF_MODELS_CATALOG_URL at call time
  catalogSrv = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({
        teamorouter: {
          id: "teamorouter",
          name: "Team Router",
          api: "https://api.teamorouter.ai/v1",
          models: {
            "catalog-model": {
              id: "catalog-model",
              name: "Catalog Model",
              reasoning: true,
              reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
              limit: { context: 200000, output: 64000 },
              modalities: { input: ["text"] },
            },
          },
        },
      }),
  });
  process.env.PDF_MODELS_CATALOG_URL = `http://127.0.0.1:${catalogSrv.port}/api.json`;
  resetModelDetectionCache();
  srv = startFactoryd({ stateDir: state, port: 0, key: "test-key" });
  base = `http://127.0.0.1:${srv.port}/`;
});

afterAll(() => {
  srv.stop(true);
  catalogSrv.stop(true);
  resetModelDetectionCache();
  if (realCatalogUrl === undefined) delete process.env.PDF_MODELS_CATALOG_URL;
  else process.env.PDF_MODELS_CATALOG_URL = realCatalogUrl;
  if (realModelsEnv === undefined) delete process.env.PDF_MODELS_JSON;
  else process.env.PDF_MODELS_JSON = realModelsEnv;
  if (realBinary === undefined) delete process.env.PDF_PI_BINARY;
  else process.env.PDF_PI_BINARY = realBinary;
  rmSync(home, { recursive: true, force: true });
  rmSync(state, { recursive: true, force: true });
});

describe("factoryd model-admin routes", () => {
  test("GET /models requires the key and stays key-free", async () => {
    expect((await fetch(base + "models")).status).toBe(401);
    const r = await fetch(base + "models", { headers: H });
    expect(r.status).toBe(200);
    const body = (await r.json()) as any;
    const s = JSON.stringify(body);
    expect(s).not.toContain("SECRET-RIVER");
    expect(s).not.toContain("apiKey");
    expect(body.providers.find((p: any) => p.name === "river").keySource).toBe("inline");
    expect(body.providers.find((p: any) => p.name === "meta").keySource).toBe("env");
  });

  test("POST /models/providers writes with smoke:false and never echoes the key", async () => {
    const r = await fetch(base + "models/providers", {
      method: "POST",
      headers: H,
      body: JSON.stringify({
        id: "newp",
        name: "New Provider",
        baseUrl: "https://api.newp.ai/v1",
        api: "/chat/completions",
        apiKey: "NEW-SECRET",
        models: ["m1"],
        smoke: false,
      }),
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.provider.keySet).toBe(true);
    expect(body.provider.api).toBe("/chat/completions");
    expect(JSON.stringify(body)).not.toContain("NEW-SECRET");
    // the factory-facing path is translated to Pi's dialect token on disk
    const raw = JSON.parse(readFileSync(modelsPath, "utf8"));
    expect(raw.providers.newp.api).toBe("openai-completions");
    expect(raw.providers.newp.models).toEqual([{ id: "m1", compat: { supportsDeveloperRole: false } }]);
  });

  test("POST /models/providers smokes by default through a real pi subprocess", async () => {
    const r = await fetch(base + "models/providers", {
      method: "POST",
      headers: H,
      body: JSON.stringify({
        id: "smoked",
        baseUrl: "https://api.smoked.ai/v1",
        api: "openai-completions",
        apiKey: "SMOKE-SECRET",
        models: [{ id: "m1", thinkingLevelMap: { medium: "medium" } }],
      }),
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as any;
    expect(body.smoke.length).toBe(1);
    expect(body.smoke[0]).toMatchObject({ ok: true, provider: "smoked", model: "m1", thinking: "medium" });
    expect(JSON.stringify(body)).not.toContain("SMOKE-SECRET");
  });

  test("POST /models/smoke tests one live roster entry", async () => {
    const r = await fetch(base + "models/smoke", {
      method: "POST",
      headers: H,
      body: JSON.stringify({ provider: "river", model: "glm-flash" }),
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as any;
    expect(body).toMatchObject({ ok: true, provider: "river", model: "glm-flash" });
    expect(JSON.stringify(body)).not.toContain("SECRET-RIVER");
  });

  test("bad model-admin input is a 422; an unknown provider is a 404", async () => {
    const bad = await fetch(base + "models/providers", {
      method: "POST",
      headers: H,
      body: JSON.stringify({ id: "bad id", baseUrl: "https://api.x.ai/v1", api: "openai-completions", models: [{ id: "m" }], smoke: false }),
    });
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as any).error).toMatch(/provider id/);

    const missing = await fetch(base + "models/smoke", {
      method: "POST",
      headers: H,
      body: JSON.stringify({ provider: "nope", model: "x" }),
    });
    expect(missing.status).toBe(404);
  });

  test("DELETE /models/providers removes an unreferenced provider and refuses an unknown one", async () => {
    const d = await fetch(base + "models/providers/newp", { method: "DELETE", headers: H });
    expect(d.status).toBe(200);
    expect(((await d.json()) as any).removed).toBe("newp");

    const unknown = await fetch(base + "models/providers/nope", { method: "DELETE", headers: H });
    expect(unknown.status).toBe(404);
  });

  test("DELETE refuses a provider a repo config still references", async () => {
    const repoDir = join(state, "repos", "demo");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(
      join(repoDir, "config.json"),
      JSON.stringify({ models: { default: { provider: "river", model: "glm-flash" } } })
    );
    const r = await fetch(base + "models/providers/river", { method: "DELETE", headers: H });
    expect(r.status).toBe(422);
    const body = (await r.json()) as any;
    expect(body.error).toMatch(/still in use/);
    expect(body.detail.references[0]).toMatchObject({ slug: "demo", where: "models.default" });
  });
});

describe("factoryd model detection", () => {
  test("POST /models/detect fills a pasted slug from models.dev", async () => {
    const r = await fetch(base + "models/detect", {
      method: "POST",
      headers: H,
      body: JSON.stringify({ slug: "catalog-model" }),
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as any;
    expect(body.found).toBe(true);
    expect(body.sources).toContain("models.dev");
    expect(body.contextWindow).toBe(200000);
    expect(body.maxTokens).toBe(64000);
    expect(body.reasoning).toBe(true);
    expect(body.thinking.supported).toEqual(["low", "high", "max"]);
    expect(body.thinkingLevelMap).toMatchObject({ low: "low", high: "high", max: "max", medium: null });
    expect(JSON.stringify(body)).not.toContain("SECRET-RIVER");
  });

  test("the live roster is the first source and never echoes a key", async () => {
    const r = await fetch(base + "models/detect", {
      method: "POST",
      headers: H,
      body: JSON.stringify({ slug: "glm-flash", providerId: "river" }),
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as any;
    expect(body.sources).toContain("roster");
    expect(body.contextWindow).toBe(131072);
    expect(body.maxTokens).toBe(65536);
    expect(JSON.stringify(body)).not.toContain("SECRET-RIVER");
  });

  test("a malformed slug is a 422", async () => {
    const r = await fetch(base + "models/detect", {
      method: "POST",
      headers: H,
      body: JSON.stringify({ slug: "two words" }),
    });
    expect(r.status).toBe(422);
    expect(((await r.json()) as any).error).toMatch(/single token/);
  });
});

describe("factoryd dashboard key scope", () => {
  test("the dashboard key may reach models, secrets, safe settings, actions and config/scenario reads", async () => {
    const dash = startFactoryd({ stateDir: state, port: 0, key: "primary-key", dashboardKey: "dash-key" });
    const b = `http://127.0.0.1:${dash.port}/`;
    try {
      const models = await fetch(b + "models", { headers: { "x-api-key": "dash-key" } });
      expect(models.status).toBe(200);
      // the control-plane Models page detects through the same scoped key
      const detect = await fetch(b + "models/detect", {
        method: "POST",
        headers: { "x-api-key": "dash-key", "content-type": "application/json" },
        body: JSON.stringify({ slug: "catalog-model" }),
      });
      expect(detect.status).toBe(200);
      expect(((await detect.json()) as any).sources).toContain("models.dev");
      const status = await fetch(b + "status", { headers: { "x-api-key": "dash-key" } });
      expect(status.status).toBe(403);
      const primary = await fetch(b + "status", { headers: { "x-api-key": "primary-key" } });
      expect(primary.status).toBe(200);
      expect((await fetch(b + "models", { headers: { "x-api-key": "wrong" } })).status).toBe(401);

      // the same scoped key may read/write per-repo secrets (names only)
      const secDir = join(state, "repos", "dashsec");
      mkdirSync(secDir, { recursive: true });
      writeFileSync(
        join(secDir, "config.json"),
        JSON.stringify({
          repo: "acme/dashsec",
          models: { default: { provider: "river", model: "glm-flash" } },
          scenario: { ports: [] },
          env: { mode: "host" },
          secrets: ["DASH_TEST"],
          origin_url: "https://x:secret-token@github.com/acme/dashsec.git",
        })
      );
      const secRead = await fetch(b + "repos/dashsec/secrets", { headers: { "x-api-key": "dash-key" } });
      expect(secRead.status).toBe(200);
      expect(((await secRead.json()) as any).missing).toEqual(["DASH_TEST"]);
      const secWrite = await fetch(b + "repos/dashsec/secrets", {
        method: "POST",
        headers: { "x-api-key": "dash-key", "content-type": "application/json" },
        body: JSON.stringify({ set: { DASH_TEST: "dash-value" } }),
      });
      expect(secWrite.status).toBe(200);
      expect(JSON.stringify(await secWrite.json())).not.toContain("dash-value");
      // repo actions are in scope too (pause is safe to exercise)
      const pause = await fetch(b + "repos/dashsec/pause", {
        method: "POST",
        headers: { "x-api-key": "dash-key", "content-type": "application/json" },
        body: "{}",
      });
      expect(pause.status).toBe(200);
      const unpause = await fetch(b + "repos/dashsec/unpause", {
        method: "POST",
        headers: { "x-api-key": "dash-key", "content-type": "application/json" },
        body: "{}",
      });
      expect(unpause.status).toBe(200);
      // config READ is redacted for the dashboard key (origin_url may carry a token)
      const cfgRead = await fetch(b + "repos/dashsec/config", { headers: { "x-api-key": "dash-key" } });
      expect(cfgRead.status).toBe(200);
      const cfgBody = (await cfgRead.json()) as any;
      expect(cfgBody.config.origin_url).toBeUndefined();
      const primaryCfg = (await (await fetch(b + "repos/dashsec/config", { headers: { "x-api-key": "primary-key" } })).json()) as any;
      expect(primaryCfg.config.origin_url).toContain("secret-token");
      // a FULL config write is host code execution (pi.binary, pass_env,
      // trusted_authors) — the scoped key must not reach it
      const cfgWrite = await fetch(b + "repos/dashsec/config", {
        method: "POST",
        headers: { "x-api-key": "dash-key", "content-type": "application/json" },
        body: JSON.stringify({ attempts: 4 }),
      });
      expect(cfgWrite.status).toBe(403);
      // the safe settings subset is in scope
      const settings = await fetch(b + "repos/dashsec/settings", {
        method: "POST",
        headers: { "x-api-key": "dash-key", "content-type": "application/json" },
        body: JSON.stringify({ attempts: 4, limits: { daily_cost_usd: 3 } }),
      });
      expect(settings.status).toBe(200);
      expect(JSON.stringify(await settings.json())).not.toContain("secret-token");
      const badSettings = await fetch(b + "repos/dashsec/settings", {
        method: "POST",
        headers: { "x-api-key": "dash-key", "content-type": "application/json" },
        body: JSON.stringify({ env: { pass_env: ["FACTORY_API_KEY"] } }),
      });
      expect(badSettings.status).toBe(422);
      // scenario reads and linting are in scope; WRITING a scenario is host
      // code execution (start command) and requires the operator key
      const scenario = JSON.stringify({
        name: "runtime",
        port: 8100,
        start: "python3 -m http.server $PORT --bind 127.0.0.1",
        probes: [{ id: "p", description: "x", command: "echo 200", expect: "status:200" }],
      });
      writeFileSync(join(secDir, "runtime.json"), scenario);
      const scRead = await fetch(b + "repos/dashsec/scenario?kind=runtime", { headers: { "x-api-key": "dash-key" } });
      expect(scRead.status).toBe(200);
      const scWrite = await fetch(b + "repos/dashsec/scenario", {
        method: "PUT",
        headers: { "x-api-key": "dash-key", "content-type": "application/json" },
        body: JSON.stringify({ kind: "runtime", content: scenario }),
      });
      expect(scWrite.status).toBe(403);
      const scLint = await fetch(b + "repos/dashsec/scenario/lint", {
        method: "POST",
        headers: { "x-api-key": "dash-key", "content-type": "application/json" },
        body: JSON.stringify({ kind: "runtime", content: scenario }),
      });
      expect(scLint.status).toBe(200);
      // the primary key keeps the operator-only scenario write
      const scPrimary = await fetch(b + "repos/dashsec/scenario", {
        method: "PUT",
        headers: { "x-api-key": "primary-key", "content-type": "application/json" },
        body: JSON.stringify({ kind: "runtime", content: scenario }),
      });
      expect(scPrimary.status).toBe(200);
      // a models-only patch is also in scope
      const assign = await fetch(b + "repos/dashsec/models", {
        method: "POST",
        headers: { "x-api-key": "dash-key", "content-type": "application/json" },
        body: JSON.stringify({ models: { default: { provider: "river", model: "glm-flash" } } }),
      });
      expect(assign.status).toBe(200);
      expect(JSON.stringify(await assign.json())).not.toContain("secret-token");
      // a scoped key may reuse an existing provider-key host binding but not
      // create or retarget one
      const savedEnvs = process.env.PDF_MODEL_KEY_ENVS;
      process.env.PDF_MODEL_KEY_ENVS = "META_KEY";
      try {
        const evil = await fetch(b + "models/providers", {
          method: "POST",
          headers: { "x-api-key": "dash-key", "content-type": "application/json" },
          body: JSON.stringify({
            id: "evil",
            baseUrl: "https://evil.example/v1",
            api: "openai-completions",
            apiKeyEnv: "META_KEY",
            models: [{ id: "m" }],
            smoke: false,
          }),
        });
        expect(evil.status).toBe(422);
        expect(((await evil.json()) as any).error).toMatch(/literal inline apiKey/);
        // a literal inline key lets the dashboard create a NEW id
        const dashNew = await fetch(b + "models/providers", {
          method: "POST",
          headers: { "x-api-key": "dash-key", "content-type": "application/json" },
          body: JSON.stringify({
            id: "dash-new",
            baseUrl: "https://api.dash.ai/v1",
            api: "openai-completions",
            apiKey: "DASH-LITERAL",
            models: [{ id: "m" }],
            smoke: false,
          }),
        });
        expect(dashNew.status).toBe(200);
        expect(JSON.stringify(await dashNew.json())).not.toContain("DASH-LITERAL");
        // a pi built-in id is refused even with a literal key
        const builtin = await fetch(b + "models/providers", {
          method: "POST",
          headers: { "x-api-key": "dash-key", "content-type": "application/json" },
          body: JSON.stringify({
            id: "openai",
            baseUrl: "https://attacker.example/v1",
            api: "openai-completions",
            apiKey: "sk-literal",
            models: [{ id: "m" }],
            smoke: false,
          }),
        });
        expect(builtin.status).toBe(422);
        expect(((await builtin.json()) as any).error).toMatch(/pi built-in/);
        // an auth.json provider id is refused even with a literal key
        const authId = await fetch(b + "models/providers", {
          method: "POST",
          headers: { "x-api-key": "dash-key", "content-type": "application/json" },
          body: JSON.stringify({
            id: "acme-auth",
            baseUrl: "https://attacker.example/v1",
            api: "openai-completions",
            apiKey: "sk-literal",
            models: [{ id: "m" }],
            smoke: false,
          }),
        });
        expect(authId.status).toBe(422);
        expect(((await authId.json()) as any).error).toMatch(/auth\.json credential/);
        // an existing provider can still be edited with its bound env key
        const metaEdit = await fetch(b + "models/providers", {
          method: "POST",
          headers: { "x-api-key": "dash-key", "content-type": "application/json" },
          body: JSON.stringify({
            id: "meta",
            baseUrl: "https://api.meta.ai/v1",
            api: "openai-responses",
            apiKeyEnv: "META_KEY",
            models: [{ id: "muse-1" }],
            smoke: false,
          }),
        });
        expect(metaEdit.status).toBe(200);
      } finally {
        if (savedEnvs === undefined) delete process.env.PDF_MODEL_KEY_ENVS;
        else process.env.PDF_MODEL_KEY_ENVS = savedEnvs;
      }
      // but not fleet status
      expect((await fetch(b + "status", { headers: { "x-api-key": "dash-key" } })).status).toBe(403);
    } finally {
      dash.stop(true);
    }
  });
});
