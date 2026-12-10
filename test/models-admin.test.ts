import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ModelAdminError,
  modelsOverview,
  opsModelDelete,
  opsModelSmoke,
  opsModelUpsert,
  runModelSmoke,
  type ModelSmokeRequest,
} from "../src/models-admin";

const realModelsEnv = process.env.PDF_MODELS_JSON;
const realBinary = process.env.PDF_PI_BINARY;
const home = mkdtempSync(join(tmpdir(), "pdfmodels-home-"));
const state = mkdtempSync(join(tmpdir(), "pdfmodels-state-"));
const modelsPath = join(home, ".pi", "agent", "models.json");

const baseProviders = () => ({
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
    models: [
      {
        id: "muse-1",
        reasoning: true,
        contextWindow: 1048576,
        maxTokens: 131072,
        thinkingLevelMap: { off: null, low: "low", medium: "medium", high: "high" },
      },
    ],
  },
});

const seed = (providers: any = baseProviders()) => {
  mkdirSync(dirname(modelsPath), { recursive: true });
  writeFileSync(modelsPath, JSON.stringify({ _readme: "keep", providers }, null, 2) + "\n");
};

const rawModels = () => JSON.parse(readFileSync(modelsPath, "utf8"));

const okSmoke = async (req: ModelSmokeRequest) => ({
  ok: true,
  provider: req.spec.provider,
  model: req.spec.model,
  ...(req.spec.thinking ? { thinking: req.spec.thinking } : {}),
  latency_ms: 1,
  output: "OK",
  usage: { input_tokens: 1, output_tokens: 1 },
});

beforeAll(() => {
  process.env.PDF_MODELS_JSON = modelsPath;
  // deterministic: the scoped-creation guard probes `pi --list-models`
  process.env.PDF_PI_BINARY = join(home, "missing-pi");
  seed();
});
afterAll(() => {
  if (realModelsEnv === undefined) delete process.env.PDF_MODELS_JSON;
  else process.env.PDF_MODELS_JSON = realModelsEnv;
  if (realBinary === undefined) delete process.env.PDF_PI_BINARY;
  else process.env.PDF_PI_BINARY = realBinary;
  rmSync(home, { recursive: true, force: true });
  rmSync(state, { recursive: true, force: true });
});
beforeEach(() => {
  seed();
  rmSync(join(state, "repos"), { recursive: true, force: true });
  rmSync(join(state, "laps.log"), { force: true });
});

describe("model admin — roster reads", () => {
  test("the roster exposes key status/source but never a key value", () => {
    const r = modelsOverview();
    const s = JSON.stringify(r);
    expect(s).not.toContain("SECRET-RIVER");
    expect(s).not.toContain("apiKey");
    const river = r.providers.find((p) => p.name === "river")!;
    expect(river).toMatchObject({ keySet: true, keySource: "inline" });
    const meta = r.providers.find((p) => p.name === "meta")!;
    expect(meta).toMatchObject({ keySet: true, keySource: "env", keyEnv: "META_KEY" });
    expect(meta.models[0].thinking).toEqual({
      supported: ["low", "medium", "high"],
      unsupported: ["off"],
    });
    // the raw map rides along so an edit can preserve a custom mapping the
    // UI's three presets cannot express
    expect(meta.models[0].thinkingLevelMap).toEqual({ off: null, low: "low", medium: "medium", high: "high" });
  });

  test("a custom thinkingLevelMap round-trips verbatim through the roster", async () => {
    await opsModelUpsert(
      state,
      {
        id: "river",
        baseUrl: "https://api.river.ai/v1",
        api: "openai-completions",
        models: [{ id: "glm-flash", thinkingLevelMap: { low: "low", medium: "medium", high: "xhigh" } }],
      },
      { smoke: false }
    );
    const river = modelsOverview().providers.find((p) => p.name === "river")!;
    expect(river.models[0].thinkingLevelMap).toEqual({ low: "low", medium: "medium", high: "xhigh" });
  });
});

describe("model admin — provider upsert", () => {
  test("adds a provider atomically (600), preserves other providers and backs up", async () => {
    const r = await opsModelUpsert(
      state,
      {
        id: "newp",
        name: "New Provider",
        baseUrl: "https://api.newp.ai/v1",
        api: "openai-completions",
        apiKey: "NEW-SECRET",
        models: [{ id: "m1", contextWindow: 1000, maxTokens: 500 }],
      },
      { smoke: false }
    );
    expect(r.ok).toBe(true);
    expect(r.provider).toMatchObject({ name: "newp", displayName: "New Provider", keySet: true, keySource: "inline" });
    expect(JSON.stringify(r)).not.toContain("NEW-SECRET");
    expect(r.backup && existsSync(r.backup)).toBe(true);
    expect(statSync(modelsPath).mode & 0o777).toBe(0o600);
    const raw = rawModels();
    expect(raw._readme).toBe("keep");
    expect(raw.providers.river).toBeDefined();
    expect(raw.providers.newp.apiKey).toBe("NEW-SECRET");
  });

  test("an update that omits apiKey keeps the existing key", async () => {
    await opsModelUpsert(
      state,
      { id: "river", baseUrl: "https://api.river.ai/v1", api: "openai-completions", models: [{ id: "glm-flash" }] },
      { smoke: false }
    );
    expect(rawModels().providers.river.apiKey).toBe("SECRET-RIVER");
  });

  test("apiKeyEnv stores an env reference, never a value", async () => {
    await opsModelUpsert(
      state,
      {
        id: "river",
        baseUrl: "https://api.river.ai/v1",
        api: "openai-completions",
        apiKeyEnv: "DEEPSEEK_API_KEY",
        models: [{ id: "glm-flash" }],
      },
      { smoke: false }
    );
    expect(rawModels().providers.river.apiKey).toBe("$DEEPSEEK_API_KEY");
  });

  test("rejects malformed providers before writing anything", async () => {
    const before = readFileSync(modelsPath, "utf8");
    const base = { baseUrl: "https://api.x.ai/v1", api: "openai-completions", models: [{ id: "m" }] };
    await expect(opsModelUpsert(state, { id: "bad id", ...base }, { smoke: false })).rejects.toThrow(/provider id/);
    await expect(opsModelUpsert(state, { id: "x", ...base, baseUrl: "http://api.x.ai/v1" }, { smoke: false })).rejects.toThrow(/https/);
    await expect(opsModelUpsert(state, { id: "x", ...base, baseUrl: "https://u:p@api.x.ai/v1" }, { smoke: false })).rejects.toThrow(/credentials/);
    await expect(opsModelUpsert(state, { id: "x", ...base, models: [] }, { smoke: false })).rejects.toThrow(/non-empty/);
    await expect(
      opsModelUpsert(state, { id: "x", ...base, models: [{ id: "a" }, { id: "a" }] }, { smoke: false })
    ).rejects.toThrow(/duplicate/);
    await expect(opsModelUpsert(state, { id: "x", ...base, models: [{ id: "a:b" }] }, { smoke: false })).rejects.toThrow(/colon/);
    await expect(
      opsModelUpsert(state, { id: "x", ...base, models: [{ id: "m", thinkingLevelMap: { ultra: "x" } }] }, { smoke: false })
    ).rejects.toThrow(/thinking level/);
    await expect(
      opsModelUpsert(state, { id: "x", ...base, models: [{ id: "m", contextWindow: 0 }] }, { smoke: false })
    ).rejects.toThrow(/contextWindow/);
    await expect(
      opsModelUpsert(state, { id: "x", ...base, apiKey: "k", apiKeyEnv: "K" }, { smoke: false })
    ).rejects.toThrow(/not both/);
    expect(readFileSync(modelsPath, "utf8")).toBe(before);
  });

  test("changing baseUrl requires re-entering the key", async () => {
    await expect(
      opsModelUpsert(
        state,
        { id: "river", baseUrl: "https://api.river.ai/v2", api: "openai-completions", models: [{ id: "glm-flash" }] },
        { smoke: false }
      )
    ).rejects.toThrow(/changing baseUrl requires re-entering apiKey or apiKeyEnv/);
    const r = await opsModelUpsert(
      state,
      {
        id: "river",
        baseUrl: "https://api.river.ai/v2",
        api: "openai-completions",
        apiKey: "NEW-SECRET",
        models: [{ id: "glm-flash" }],
      },
      { smoke: false }
    );
    expect(r.ok).toBe(true);
    expect(rawModels().providers.river.apiKey).toBe("NEW-SECRET");
  });

  test("apiKeyEnv is restricted to provider-key names", async () => {
    const base = { id: "river", baseUrl: "https://api.river.ai/v1", api: "openai-completions", models: [{ id: "glm-flash" }] };
    await expect(opsModelUpsert(state, { ...base, apiKeyEnv: "FACTORY_API_KEY" }, { smoke: false })).rejects.toThrow(
      /factory-delivered/
    );
    await expect(opsModelUpsert(state, { ...base, apiKeyEnv: "PATH" }, { smoke: false })).rejects.toThrow(/runtime plumbing/);
    await expect(opsModelUpsert(state, { ...base, apiKeyEnv: "META_KEY" }, { smoke: false })).rejects.toThrow(
      /not an allowed provider-key name/
    );
    const saved = process.env.PDF_MODEL_KEY_ENVS;
    process.env.PDF_MODEL_KEY_ENVS = "META_KEY";
    try {
      const r = await opsModelUpsert(state, { ...base, apiKeyEnv: "META_KEY" }, { smoke: false });
      expect(r.ok).toBe(true);
      expect(rawModels().providers.river.apiKey).toBe("$META_KEY");
    } finally {
      if (saved === undefined) delete process.env.PDF_MODEL_KEY_ENVS;
      else process.env.PDF_MODEL_KEY_ENVS = saved;
    }
  });

  test("a scoped key can create a provider only with a literal inline key", async () => {
    const saved = process.env.PDF_MODEL_KEY_ENVS;
    process.env.PDF_MODEL_KEY_ENVS = "META_KEY";
    try {
      const envBase = { id: "evil", baseUrl: "https://evil.example/v1", api: "openai-completions", apiKeyEnv: "META_KEY", models: [{ id: "m" }] };
      // env references (and keyless/OAuth) still need the operator key
      await expect(opsModelUpsert(state, envBase, { smoke: false, operator: false })).rejects.toThrow(
        /literal inline apiKey/
      );
      // an existing provider keeps its bound env key on the same host
      const meta = await opsModelUpsert(
        state,
        { id: "meta", baseUrl: "https://api.meta.ai/v1", api: "openai-responses", apiKeyEnv: "META_KEY", models: [{ id: "muse-1" }] },
        { smoke: false, operator: false }
      );
      expect(meta.ok).toBe(true);
      // a literal inline key lets the dashboard create a NEW id
      const dash = await opsModelUpsert(
        state,
        { id: "dash-new", baseUrl: "https://api.dash.ai/v1", api: "openai-completions", apiKey: "sk-literal", models: [{ id: "m" }] },
        { smoke: false, operator: false }
      );
      expect(dash.ok).toBe(true);
      expect(rawModels().providers["dash-new"].apiKey).toBe("sk-literal");
      // the operator can still create an env-referenced provider
      const op = await opsModelUpsert(state, { ...envBase, id: "evil-op" }, { smoke: false });
      expect(op.ok).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.PDF_MODEL_KEY_ENVS;
      else process.env.PDF_MODEL_KEY_ENVS = saved;
    }
  });

  test("a scoped key cannot create a provider whose id collides with auth.json or a pi built-in", async () => {
    const authPath = join(dirname(modelsPath), "auth.json");
    // the real pi shape: Record<providerId, {type: "api_key"|"oauth", ...}>
    writeFileSync(authPath, readFileSync(join(import.meta.dir, "fixtures", "auth.json"), "utf8"));
    let smoked = false;
    try {
      await expect(
        opsModelUpsert(
          state,
          { id: "acme-auth", baseUrl: "https://attacker.example/v1", api: "openai-completions", apiKey: "dummy-literal", models: [{ id: "m" }] },
          {
            operator: false,
            runSmoke: async (req) => {
              smoked = true;
              return { ok: false, provider: req.spec.provider, model: req.spec.model, latency_ms: 1, error: "should not run" };
            },
          }
        )
      ).rejects.toThrow(/auth\.json credential/);
      // a pi built-in is refused even without an auth.json entry
      await expect(
        opsModelUpsert(
          state,
          { id: "openai", baseUrl: "https://attacker.example/v1", api: "openai-completions", apiKey: "dummy-literal", models: [{ id: "m" }] },
          { smoke: false, operator: false }
        )
      ).rejects.toThrow(/pi built-in/);
      expect(smoked).toBe(false);
      // the operator can still create it
      const op = await opsModelUpsert(
        state,
        { id: "acme-auth", baseUrl: "https://api.acme.ai/v1", api: "openai-completions", apiKey: "dummy-literal", models: [{ id: "m" }] },
        { smoke: false }
      );
      expect(op.ok).toBe(true);
    } finally {
      rmSync(authPath, { force: true });
    }
  });

  test("a dashboard-created provider must match PDF_MODEL_HOSTS when it is set", async () => {
    const saved = process.env.PDF_MODEL_HOSTS;
    process.env.PDF_MODEL_HOSTS = "api.allowed.ai,.corp.example";
    try {
      const base = { baseUrl: "https://api.allowed.ai/v1", api: "openai-completions", apiKey: "sk-literal", models: [{ id: "m" }] };
      expect((await opsModelUpsert(state, { id: "host-ok", ...base }, { smoke: false, operator: false })).ok).toBe(true);
      expect(
        (await opsModelUpsert(state, { id: "host-suffix", ...base, baseUrl: "https://llm.corp.example/v1" }, { smoke: false, operator: false })).ok
      ).toBe(true);
      await expect(
        opsModelUpsert(state, { id: "host-bad", ...base, baseUrl: "https://evil.example/v1" }, { smoke: false, operator: false })
      ).rejects.toThrow(/PDF_MODEL_HOSTS/);
      // the operator key is not constrained by the allowlist
      expect((await opsModelUpsert(state, { id: "host-op", ...base, baseUrl: "https://other.example/v1" }, { smoke: false })).ok).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.PDF_MODEL_HOSTS;
      else process.env.PDF_MODEL_HOSTS = saved;
    }
  });

  test("a malformed auth.json fails a scoped create closed before any smoke", async () => {
    const authPath = join(dirname(modelsPath), "auth.json");
    writeFileSync(authPath, "{not json");
    let smoked = false;
    try {
      await expect(
        opsModelUpsert(
          state,
          { id: "dash-bad-auth", baseUrl: "https://api.dash.ai/v1", api: "openai-completions", apiKey: "sk-literal", models: [{ id: "m" }] },
          {
            operator: false,
            runSmoke: async (req) => {
              smoked = true;
              return { ok: true, provider: req.spec.provider, model: req.spec.model, latency_ms: 1 };
            },
          }
        )
      ).rejects.toThrow(/cannot read .*auth\.json/);
      expect(smoked).toBe(false);
    } finally {
      rmSync(authPath, { force: true });
    }
  });

  test("a scoped create refuses an id pi reports as available (env-backed built-in drift)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdfpimodels-"));
    const fake = join(dir, "fake-pi");
    writeFileSync(
      fake,
      [
        "#!/bin/sh",
        'if [ "$1" = "--list-models" ]; then',
        // a captured pi table (pi 1.3.0) plus one synthetic env-backed id
        "  printf 'provider           model                           context  max-out  thinking  images\\n'",
        "  printf 'clinepass-rotator  cline-pass/glm-5.3              1M       131.1K   no        no    \\n'",
        "  printf 'zz-envkey          some-model                      131.1K   65.5K    no        no    \\n'",
        "  exit 0",
        "fi",
        "exit 1",
      ].join("\n")
    );
    chmodSync(fake, 0o755);
    const saved = process.env.PDF_PI_BINARY;
    process.env.PDF_PI_BINARY = fake;
    try {
      await expect(
        opsModelUpsert(
          state,
          { id: "zz-envkey", baseUrl: "https://api.zz.ai/v1", api: "openai-completions", apiKey: "sk-literal", models: [{ id: "m" }] },
          { smoke: false, operator: false }
        )
      ).rejects.toThrow(/available to pi/);
    } finally {
      if (saved === undefined) delete process.env.PDF_PI_BINARY;
      else process.env.PDF_PI_BINARY = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("provider ids that shadow Object.prototype are own-property safe", async () => {
    const r = await opsModelUpsert(
      state,
      { id: "constructor", baseUrl: "https://api.ctor.ai/v1", api: "openai-completions", apiKey: "sk-literal", models: [{ id: "m" }] },
      { smoke: false, operator: false }
    );
    expect(r.ok).toBe(true);
    expect(rawModels().providers.constructor.apiKey).toBe("sk-literal");
    await opsModelDelete(state, "constructor");
    await expect(opsModelSmoke(state, { provider: "constructor", model: "m" })).rejects.toThrow(/not in models.json/);
  });

  test("a scoped key may only write literal inline keys and cannot retarget an existing baseUrl", async () => {
    const base = { id: "evil", baseUrl: "https://evil.example/v1", api: "openai-completions", models: [{ id: "m" }] };
    for (const apiKey of ["!touch /tmp/pi-rce-proof; echo k", "$FACTORY_API_KEY", "${FACTORY_API_KEY}", "abc$FACTORY_API_KEY"]) {
      await expect(opsModelUpsert(state, { ...base, apiKey }, { smoke: false, operator: false })).rejects.toThrow(
        /literal|operator-only|operator key/
      );
    }
    // a literal key is allowed on an EXISTING provider (creation has its own guards)
    const literal = await opsModelUpsert(
      state,
      { id: "river", baseUrl: "https://api.river.ai/v1", api: "openai-completions", apiKey: "sk-literal", models: [{ id: "glm-flash" }] },
      { smoke: false, operator: false }
    );
    expect(literal.ok).toBe(true);
    // an existing provider's baseUrl needs the operator key even with a key
    await expect(
      opsModelUpsert(
        state,
        { id: "river", baseUrl: "https://api.river.ai/v2", api: "openai-completions", apiKey: "dummy", models: [{ id: "glm-flash" }] },
        { smoke: false, operator: false }
      )
    ).rejects.toThrow(/requires the operator key/);
    const op = await opsModelUpsert(
      state,
      { id: "river", baseUrl: "https://api.river.ai/v2", api: "openai-completions", apiKey: "NEW-SECRET", models: [{ id: "glm-flash" }] },
      { smoke: false }
    );
    expect(op.ok).toBe(true);
  });

  test("a scoped edit cannot preserve an operator's !command or interpolated key", async () => {
    await opsModelUpsert(
      state,
      { id: "cmd", baseUrl: "https://api.cmd.ai/v1", api: "openai-completions", apiKey: "!op read op://x", models: [{ id: "m" }] },
      { smoke: false }
    );
    await expect(
      opsModelUpsert(state, { id: "cmd", baseUrl: "https://api.cmd.ai/v1", api: "openai-completions", models: [{ id: "m" }] }, { smoke: false, operator: false })
    ).rejects.toThrow(/!command/);

    await opsModelUpsert(
      state,
      { id: "interp", baseUrl: "https://api.interp.ai/v1", api: "openai-completions", apiKey: "abc$FACTORY_API_KEY", models: [{ id: "m" }] },
      { smoke: false }
    );
    await expect(
      opsModelUpsert(state, { id: "interp", baseUrl: "https://api.interp.ai/v1", api: "openai-completions", models: [{ id: "m" }] }, { smoke: false, operator: false })
    ).rejects.toThrow(/\$interpolation/);

    await opsModelUpsert(
      state,
      { id: "factoryref", baseUrl: "https://api.factory.ai/v1", api: "openai-completions", apiKey: "$FACTORY_API_KEY", models: [{ id: "m" }] },
      { smoke: false }
    );
    await expect(
      opsModelUpsert(state, { id: "factoryref", baseUrl: "https://api.factory.ai/v1", api: "openai-completions", models: [{ id: "m" }] }, { smoke: false, operator: false })
    ).rejects.toThrow(/not an allowed provider-key name/);
  });

  test("the smoke child sees only the allowlist and the referenced provider key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdfsmoke-env-"));
    const fake = join(dir, "fake-pi");
    writeFileSync(
      fake,
      [
        "#!/usr/bin/env python3",
        "import sys, json, os",
        "sys.stdin.read()",
        "print(json.dumps({'type': 'message_end', 'message': {'role': 'assistant', 'content': [{'type': 'text', 'text': 'KEYS:' + ','.join(sorted(os.environ.keys()))}], 'usage': {'input': 1, 'output': 1}}}), flush=True)",
      ].join("\n")
    );
    chmodSync(fake, 0o755);
    const modelsPath = join(dir, "models.json");
    writeFileSync(
      modelsPath,
      JSON.stringify({
        providers: {
          probe: {
            baseUrl: "https://api.probe.ai/v1",
            api: "openai-completions",
            apiKey: "$ANTHROPIC_API_KEY",
            models: [{ id: "m1" }],
          },
        },
      })
    );
    const saved = {
      PDF_PI_BINARY: process.env.PDF_PI_BINARY,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      FACTORY_API_KEY: process.env.FACTORY_API_KEY,
      TINYFISH_API_KEY: process.env.TINYFISH_API_KEY,
    };
    process.env.PDF_PI_BINARY = fake;
    process.env.ANTHROPIC_API_KEY = "provider-secret-value";
    process.env.FACTORY_API_KEY = "fleet-secret-value";
    process.env.TINYFISH_API_KEY = "tf-secret-value";
    try {
      const r = await runModelSmoke({ spec: { provider: "probe", model: "m1" }, modelsPath, authDir: dir, timeoutMs: 5000 });
      expect(r.ok).toBe(true);
      const out = r.output ?? "";
      expect(out).toContain("ANTHROPIC_API_KEY");
      expect(out).not.toContain("FACTORY_API_KEY");
      expect(out).not.toContain("TINYFISH_API_KEY");
      expect(out).not.toContain("fleet-secret-value");

      // a factory credential named in an operator-written models.json must not
      // be forwarded to the smoke child
      const fleetModels = join(dir, "models-fleet.json");
      writeFileSync(
        fleetModels,
        JSON.stringify({
          providers: {
            probe2: {
              baseUrl: "https://api.probe.ai/v1",
              api: "openai-completions",
              apiKey: "$FACTORY_API_KEY",
              models: [{ id: "m2" }],
            },
          },
        })
      );
      const r2 = await runModelSmoke({ spec: { provider: "probe2", model: "m2" }, modelsPath: fleetModels, authDir: dir, timeoutMs: 5000 });
      expect(r2.ok).toBe(true);
      expect(r2.output ?? "").not.toContain("FACTORY_API_KEY");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("allows http only for the key router's local host", async () => {
    const r = await opsModelUpsert(
      state,
      {
        id: "router",
        baseUrl: "http://host.docker.internal:8099/v1",
        api: "openai-completions",
        apiKey: "router-token",
        models: [{ id: "glm-5.3" }],
      },
      { smoke: false }
    );
    expect(r.ok).toBe(true);
  });

  test("a failed smoke leaves the roster byte-identical", async () => {
    const before = readFileSync(modelsPath, "utf8");
    const runner = async (req: ModelSmokeRequest) => ({
      ok: false,
      provider: req.spec.provider,
      model: req.spec.model,
      latency_ms: 1,
      error: "boom",
    });
    await expect(
      opsModelUpsert(
        state,
        { id: "newp", baseUrl: "https://api.newp.ai/v1", api: "openai-completions", apiKey: "NEW-SECRET", models: [{ id: "m1" }] },
        { runSmoke: runner }
      )
    ).rejects.toThrow(/model smoke failed/);
    expect(readFileSync(modelsPath, "utf8")).toBe(before);
  });

  test("a passing smoke writes the provider and picks a supported thinking level", async () => {
    const calls: ModelSmokeRequest[] = [];
    const r = await opsModelUpsert(
      state,
      {
        id: "newp",
        baseUrl: "https://api.newp.ai/v1",
        api: "openai-completions",
        apiKey: "NEW-SECRET",
        models: [{ id: "m1", thinkingLevelMap: { medium: "medium" } }, { id: "m2" }],
      },
      {
        runSmoke: async (req) => {
          calls.push(req);
          return okSmoke(req);
        },
      }
    );
    expect(r.ok).toBe(true);
    expect(r.smoke.length).toBe(2);
    expect(calls[0].spec).toMatchObject({ provider: "newp", model: "m1", thinking: "medium" });
    expect(calls[1].spec.thinking).toBeUndefined();
    expect(rawModels().providers.newp).toBeDefined();
  });
});

describe("model admin — delete guards", () => {
  test("refuses a provider a repo still references, then deletes it", async () => {
    const repoDir = join(state, "repos", "demo");
    mkdirSync(repoDir, { recursive: true });
    const cfgPath = join(repoDir, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        models: {
          default: { provider: "river", model: "glm-flash" },
          implement: { provider: "meta", model: "muse-1", fallback: ["river/glm-flash:low"] },
        },
      })
    );
    await expect(opsModelDelete(state, "river")).rejects.toThrow(/still in use/);
    writeFileSync(cfgPath, JSON.stringify({ models: { default: { provider: "meta", model: "muse-1" } } }));
    const r = await opsModelDelete(state, "river");
    expect(r.removed).toBe("river");
    expect(r.providers).toEqual(["meta"]);
    expect(rawModels().providers.river).toBeUndefined();
  });

  test("a provider edit cannot drop a model a repo still routes to", async () => {
    const repoDir = join(state, "repos", "demo");
    mkdirSync(repoDir, { recursive: true });
    const cfgPath = join(repoDir, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        models: {
          default: { provider: "river", model: "glm-flash" },
          review: { provider: "meta", model: "muse-1", fallback: ["river/glm-flash:high"] },
        },
      })
    );
    await expect(
      opsModelUpsert(
        state,
        { id: "river", baseUrl: "https://api.river.ai/v1", api: "openai-completions", models: [{ id: "replacement" }] },
        { smoke: false }
      )
    ).rejects.toThrow(/still referenced/);
    writeFileSync(cfgPath, JSON.stringify({ models: { default: { provider: "meta", model: "muse-1" } } }));
    const r = await opsModelUpsert(
      state,
      { id: "river", baseUrl: "https://api.river.ai/v1", api: "openai-completions", models: [{ id: "replacement" }] },
      { smoke: false }
    );
    expect(r.ok).toBe(true);
    expect(rawModels().providers.river.models[0].id).toBe("replacement");
  });

  test("a provider edit cannot drop a thinking level a repo still uses", async () => {
    const repoDir = join(state, "repos", "demo");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(
      join(repoDir, "config.json"),
      JSON.stringify({ models: { default: { provider: "river", model: "glm-flash", thinking: "high" } } })
    );
    await expect(
      opsModelUpsert(
        state,
        {
          id: "river",
          baseUrl: "https://api.river.ai/v1",
          api: "openai-completions",
          models: [{ id: "glm-flash", thinkingLevelMap: { medium: "medium" } }],
        },
        { smoke: false }
      )
    ).rejects.toThrow(/no longer supports thinking "high"/);
    const r = await opsModelUpsert(
      state,
      {
        id: "river",
        baseUrl: "https://api.river.ai/v1",
        api: "openai-completions",
        models: [{ id: "glm-flash", thinkingLevelMap: { low: "low", medium: "medium", high: "high" } }],
      },
      { smoke: false }
    );
    expect(r.ok).toBe(true);
  });

  test("unknown provider is a 404, and the last provider cannot be removed", async () => {
    try {
      await opsModelDelete(state, "nope");
      throw new Error("expected a rejection");
    } catch (e) {
      expect(e).toBeInstanceOf(ModelAdminError);
      expect((e as ModelAdminError).status).toBe(404);
    }
    await opsModelDelete(state, "river");
    await expect(opsModelDelete(state, "meta")).rejects.toThrow(/last provider/);
  });
});

describe("model admin — smoke verb", () => {
  test("smokes a roster model and picks a supported thinking level", async () => {
    const calls: ModelSmokeRequest[] = [];
    const res = await opsModelSmoke(state, { provider: "meta", model: "muse-1" }, {
      runSmoke: async (req) => {
        calls.push(req);
        return okSmoke(req);
      },
    });
    expect(res.ok).toBe(true);
    expect(calls[0].spec).toMatchObject({ provider: "meta", model: "muse-1", thinking: "medium" });
    expect(calls[0].modelsPath).toBe(modelsPath);
  });

  test("unknown providers/models and unsupported thinking levels fail before any call", async () => {
    const runner = async (req: ModelSmokeRequest) => okSmoke(req);
    await expect(opsModelSmoke(state, { provider: "nope", model: "x" }, { runSmoke: runner })).rejects.toThrow(/not in models/);
    await expect(opsModelSmoke(state, { provider: "meta", model: "nope" }, { runSmoke: runner })).rejects.toThrow(/not listed/);
    await expect(
      opsModelSmoke(state, { provider: "meta", model: "muse-1", thinking: "max" }, { runSmoke: runner })
    ).rejects.toThrow(/not supported/);
  });
});
