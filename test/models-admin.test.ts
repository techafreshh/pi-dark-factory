import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ModelAdminError,
  modelsOverview,
  opsModelDelete,
  opsModelDetect,
  opsModelSmoke,
  opsModelUpsert,
  resetModelDetectionCache,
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
  // deterministic: the scoped-creation guard probes `pi --list-models` for
  // built-in/credential-backed ids (no hardcoded provider-id list)
  const piBin = join(home, "fake-pi");
  writeFileSync(
    piBin,
    [
      "#!/bin/sh",
      'if [ "$1" = "--list-models" ]; then',
      "  printf 'provider           model                           context  max-out  thinking  images\\n'",
      "  printf 'openai             gpt-test                        128K     16.4K    no        no    \\n'",
      "  exit 0",
      "fi",
      "exit 1",
    ].join("\n")
  );
  chmodSync(piBin, 0o755);
  process.env.PDF_PI_BINARY = piBin;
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
    expect(river).toMatchObject({ keySet: true, keySource: "inline", api: "/chat/completions" });
    const meta = r.providers.find((p) => p.name === "meta")!;
    expect(meta).toMatchObject({ keySet: true, keySource: "env", keyEnv: "META_KEY", api: "/responses" });
    // models.json keeps Pi's dialect token; the public roster exposes the path
    expect(rawModels().providers.river.api).toBe("openai-completions");
    expect(rawModels().providers.meta.api).toBe("openai-responses");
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

  test("minimal provider: endpoint path plus model ids, defaults filled", async () => {
    const r = await opsModelUpsert(
      state,
      { id: "minp", baseUrl: "https://api.minp.ai/v1", api: "/chat/completions", apiKey: "sk-minp", models: ["m1"] },
      { smoke: false }
    );
    expect(r.ok).toBe(true);
    expect(r.provider.api).toBe("/chat/completions");
    expect(rawModels().providers.minp.api).toBe("openai-completions");
    expect(rawModels().providers.minp.models).toEqual([{ id: "m1", compat: { supportsDeveloperRole: false } }]);

    // api omitted on a new provider defaults to /chat/completions
    const r2 = await opsModelUpsert(
      state,
      { id: "minp2", baseUrl: "https://api.minp.ai/v1", apiKey: "sk-minp2", models: [{ id: "m2" }] },
      { smoke: false }
    );
    expect(r2.provider.api).toBe("/chat/completions");
    expect(rawModels().providers.minp2.api).toBe("openai-completions");
  });

  test("chat-completions models default compat.supportsDeveloperRole false; explicit compat wins and round-trips", async () => {
    await opsModelUpsert(
      state,
      { id: "chatp", baseUrl: "https://api.chatp.ai/v1", api: "/chat/completions", apiKey: "sk-chat", models: [{ id: "m1" }] },
      { smoke: false }
    );
    expect(rawModels().providers.chatp.models[0].compat).toEqual({ supportsDeveloperRole: false });
    expect(modelsOverview().providers.find((p) => p.name === "chatp")!.models[0].compat).toEqual({
      supportsDeveloperRole: false,
    });

    await opsModelUpsert(
      state,
      {
        id: "chatp",
        baseUrl: "https://api.chatp.ai/v1",
        api: "/chat/completions",
        models: [{ id: "m1", compat: { maxTokensField: "max_tokens", supportsDeveloperRole: true } }],
      },
      { smoke: false }
    );
    expect(rawModels().providers.chatp.models[0].compat).toEqual({
      supportsDeveloperRole: true,
      maxTokensField: "max_tokens",
    });
    expect(modelsOverview().providers.find((p) => p.name === "chatp")!.models[0].compat).toEqual({
      supportsDeveloperRole: true,
      maxTokensField: "max_tokens",
    });

    await opsModelUpsert(
      state,
      { id: "respp", baseUrl: "https://api.respp.ai/v1", api: "/responses", apiKey: "sk-resp", models: [{ id: "m1" }] },
      { smoke: false }
    );
    expect(rawModels().providers.respp.models[0].compat).toBeUndefined();
  });

  test("every endpoint path is translated to its Pi dialect token on write", async () => {
    for (const [api, token] of [
      ["/chat/completions", "openai-completions"],
      ["/responses", "openai-responses"],
      ["/messages", "anthropic-messages"],
    ] as const) {
      const id = `path-${token}`;
      const r = await opsModelUpsert(
        state,
        { id, baseUrl: "https://api.example.com/v1", api, apiKey: "sk-x", models: ["m"] },
        { smoke: false }
      );
      expect(r.provider.api).toBe(api);
      expect(rawModels().providers[id].api).toBe(token);
    }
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
    await expect(opsModelUpsert(state, { id: "x", ...base, api: "/unknown" }, { smoke: false })).rejects.toThrow(/endpoint path/);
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

  test("a partial cost is completed with zeroes before the candidate is written", async () => {
    const r = await opsModelUpsert(
      state,
      {
        id: "costed",
        baseUrl: "https://api.costed.ai/v1",
        api: "openai-completions",
        apiKey: "k",
        models: [{ id: "m", input: ["text", "video"], cost: { input: 1, output: 2 } }],
      },
      { runSmoke: async (req) => okSmoke(req) }
    );
    expect(r.ok).toBe(true);
    expect(rawModels().providers.costed.models[0].cost).toEqual({
      input: 1,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
    });
    // pi only knows text/image; an unsupported modality must not poison the
    // roster (it would surface as Unknown provider on the next smoke)
    expect(rawModels().providers.costed.models[0].input).toEqual(["text"]);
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

  test("a candidate that never contained the provider fails before spawning pi", async () => {
    const marker = join(home, "spawned");
    const fake = join(home, "fake-pi-marker");
    writeFileSync(fake, `#!/bin/sh\ntouch '${marker}'\nexit 0\n`);
    chmodSync(fake, 0o755);
    const candidate = join(home, "candidate-missing.json");
    writeFileSync(
      candidate,
      JSON.stringify({
        providers: { other: { baseUrl: "https://api.other.ai/v1", api: "openai-completions", models: [{ id: "m" }] } },
      })
    );
    const saved = process.env.PDF_PI_BINARY;
    process.env.PDF_PI_BINARY = fake;
    try {
      const r = await runModelSmoke({ spec: { provider: "logits", model: "m" }, modelsPath: candidate, timeoutMs: 1000 });
      expect(r.ok).toBe(false);
      expect(r.error).toContain('candidate roster has no provider "logits"');
      expect(r.error).toContain("other");
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.PDF_PI_BINARY;
      else process.env.PDF_PI_BINARY = saved;
    }
  });

  test("a models.json load warning is surfaced beside pi's Unknown provider error", async () => {
    const candidate = join(home, "candidate-logits.json");
    writeFileSync(
      candidate,
      JSON.stringify({
        providers: {
          logits: {
            baseUrl: "https://api.logits.ai/v1",
            api: "openai-completions",
            apiKey: "sk-test",
            models: [{ id: "deepseek/deepseek-v4.1-flash" }],
          },
        },
      })
    );
    const fake = join(home, "fake-pi-warning");
    writeFileSync(
      fake,
      [
        "#!/bin/sh",
        "cat >/dev/null",
        "echo 'Warning: errors loading models.json:' >&2",
        "echo '  - providers.logits.models.0.cost.cacheWrite: must have required properties cacheWrite' >&2",
        "echo 'Error: Unknown provider \"logits\". Use --list-models to see available providers/models.' >&2",
        "exit 1",
      ].join("\n")
    );
    chmodSync(fake, 0o755);
    const saved = process.env.PDF_PI_BINARY;
    process.env.PDF_PI_BINARY = fake;
    try {
      const r = await runModelSmoke({
        spec: { provider: "logits", model: "deepseek/deepseek-v4.1-flash" },
        modelsPath: candidate,
        timeoutMs: 2000,
      });
      expect(r.ok).toBe(false);
      expect(r.error).toContain("errors loading models.json");
      expect(r.error).toContain("cacheWrite");
      expect(r.error).toContain("Unknown provider");
      expect(r.error).toContain("candidate providers: logits");
      expect(r.error).not.toContain("sk-test");
    } finally {
      if (saved === undefined) delete process.env.PDF_PI_BINARY;
      else process.env.PDF_PI_BINARY = saved;
    }
  });

  test("an Unknown provider failure asks the registry for the schema warning", async () => {
    const candidate = join(home, "candidate-schema.json");
    writeFileSync(
      candidate,
      JSON.stringify({
        providers: {
          logits: {
            baseUrl: "https://api.logits.ai/v1",
            api: "openai-completions",
            models: [{ id: "deepseek/deepseek-v4.1-flash" }],
          },
        },
      })
    );
    const fake = join(home, "fake-pi-schema");
    writeFileSync(
      fake,
      [
        "#!/bin/sh",
        'case "$1" in',
        "  --list-models)",
        "    echo 'Warning: errors loading models.json:' >&2",
        "    echo '  - providers.logits.models.0.input.1: must be equal to one of the allowed values' >&2",
        "    exit 0",
        "    ;;",
        "esac",
        "cat >/dev/null",
        'echo \'Error: Unknown provider "logits". Use --list-models to see available providers/models.\' >&2',
        "exit 1",
      ].join("\n")
    );
    chmodSync(fake, 0o755);
    const saved = process.env.PDF_PI_BINARY;
    process.env.PDF_PI_BINARY = fake;
    try {
      const r = await runModelSmoke({
        spec: { provider: "logits", model: "deepseek/deepseek-v4.1-flash" },
        modelsPath: candidate,
        timeoutMs: 2000,
      });
      expect(r.ok).toBe(false);
      expect(r.error).toContain("candidate providers: logits");
      expect(r.error).toContain("providers.logits.models.0.input.1");
      expect(r.error).toContain("must be equal to one of the allowed values");
    } finally {
      if (saved === undefined) delete process.env.PDF_PI_BINARY;
      else process.env.PDF_PI_BINARY = saved;
    }
  });
});

describe("model detection — roster, provider and models.dev", () => {
  // models.dev's real shape: providers keyed by id, models keyed by slug,
  // limit.context/output, reasoning_options[].values and snake_case cost.
  const catalog = {
    teamorouter: {
      id: "teamorouter",
      name: "Team Router",
      api: "https://api.teamorouter.ai/v1",
      models: {
        "glm-5.3": {
          id: "glm-5.3",
          name: "GLM 5.3",
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
          limit: { context: 131072, output: 32768 },
          modalities: { input: ["text", "video"] },
          cost: { input: 1.4, output: 4.4, cache_read: 0.26, reasoning: 0.9 },
        },
        "deepseek-v4.1-flash": {
          id: "deepseek-v4.1-flash",
          name: "DeepSeek V4.1 Flash",
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["none", "low", "high", "max"] }],
          limit: { context: 1000000, output: 384000 },
          modalities: { input: ["text"] },
        },
      },
    },
    nvidia: {
      id: "nvidia",
      name: "NVIDIA",
      api: "https://integrate.api.nvidia.com/v1",
      models: {
        "z-ai/glm-5.3": {
          id: "z-ai/glm-5.3",
          name: "GLM 5.3 on NVIDIA",
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["low", "medium", "high"] }],
          limit: { context: 1000000, output: 131072 },
          modalities: { input: ["text", "image"] },
        },
      },
    },
  };

  const noPi = async () => null;

  test("a models.dev hit fills limits, reasoning, exact levels and cost", async () => {
    const r = await opsModelDetect({ slug: "glm-5.3" }, { catalog, piListModels: noPi });
    expect(r.found).toBe(true);
    expect(r.sources).toEqual(["models.dev"]);
    expect(r.contextWindow).toBe(131072);
    expect(r.maxTokens).toBe(32768);
    expect(r.reasoning).toBe(true);
    expect(r.thinkingLevelMap).toEqual({
      off: null,
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: null,
      max: "max",
    });
    expect(r.thinking?.supported).toEqual(["low", "high", "max"]);
    // pi requires all four cost keys whenever cost is present; a catalog that
    // omits cache_write must become cacheWrite: 0, not a partial object
    expect(r.cost).toEqual({ input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 });
    // only the four cost keys pi validates are copied; a provider's extra
    // numeric price (reasoning) must not ride into the roster
    expect(r.cost).not.toHaveProperty("reasoning");
    expect(r.input).toEqual(["text"]);
  });

  test("models.dev's 'none' effort is pi's off level", async () => {
    const r = await opsModelDetect({ slug: "deepseek-v4.1-flash" }, { catalog, piListModels: noPi });
    expect(r.thinkingLevelMap?.off).toBe("none");
    expect(r.thinking?.supported).toEqual(["off", "low", "high", "max"]);
  });

  test("an existing roster entry wins over the catalog", async () => {
    seed();
    const r = await opsModelDetect({ slug: "glm-flash", providerId: "river" }, { catalog, piListModels: noPi });
    expect(r.sources).toContain("roster");
    expect(r.contextWindow).toBe(131072);
    expect(r.maxTokens).toBe(65536);
    // the catalog has no glm-flash, so nothing was merged over the roster
    expect(r.matched).toEqual({ provider: "river", model: "glm-flash" });
  });

  test("a roster thinkingLevelMap round-trips verbatim", async () => {
    seed();
    const r = await opsModelDetect({ slug: "muse-1", providerId: "meta" }, { catalog, piListModels: noPi });
    expect(r.sources).toContain("roster");
    expect(r.thinkingLevelMap).toEqual({ off: null, low: "low", medium: "medium", high: "high" });
    expect(r.reasoning).toBe(true);
  });

  test("the provider's /models limits beat the catalog and carry modalities", async () => {
    const urls: string[] = [];
    const fetchImpl = async (url: string | URL | Request) => {
      urls.push(String(url));
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "glm-5.3",
              context_length: 200000,
              max_completion_tokens: 64000,
              architecture: { input_modalities: ["text", "image", "video"] },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };
    const r = await opsModelDetect(
      { slug: "glm-5.3", baseUrl: "https://api.river.ai/v1", api: "openai-completions", apiKey: "typed-key" },
      { catalog, fetchImpl, piListModels: noPi }
    );
    expect(urls).toEqual(["https://api.river.ai/v1/models"]);
    expect(r.sources).toContain("provider");
    expect(r.sources).toContain("models.dev");
    expect(r.contextWindow).toBe(200000);
    expect(r.maxTokens).toBe(64000);
    expect(r.input).toEqual(["text", "image"]);
  });

  test("a changed base URL never receives the provider's stored key", async () => {
    seed();
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return new Response("{}", { status: 200 });
    };
    const r = await opsModelDetect(
      { slug: "glm-flash", providerId: "river", baseUrl: "https://api.attacker.example/v1" },
      { catalog: {}, fetchImpl, piListModels: noPi }
    );
    expect(calls).toBe(0);
    expect(r.notes.join(" ")).toMatch(/base URL changed/);
    // the roster entry itself is still local and safe to read
    expect(r.sources).toContain("roster");
  });

  test("a stored inline key is used only at the provider's own base URL", async () => {
    seed();
    let auth = "";
    const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
      auth = new Headers(init?.headers).get("authorization") ?? "";
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    };
    await opsModelDetect({ slug: "glm-flash", providerId: "river" }, { catalog: {}, fetchImpl, piListModels: noPi });
    expect(auth).toBe("Bearer SECRET-RIVER");
  });

  test("a stored env key resolves from the daemon environment", async () => {
    seed();
    const previous = process.env.META_KEY;
    process.env.META_KEY = "META-SECRET";
    try {
      let auth = "";
      const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
        auth = new Headers(init?.headers).get("authorization") ?? "";
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      };
      await opsModelDetect({ slug: "muse-1", providerId: "meta" }, { catalog: {}, fetchImpl, piListModels: noPi });
      expect(auth).toBe("Bearer META-SECRET");
    } finally {
      if (previous === undefined) delete process.env.META_KEY;
      else process.env.META_KEY = previous;
    }
  });

  test("a typed env reference is not resolved by the read-only detector", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return new Response("{}", { status: 200 });
    };
    const r = await opsModelDetect(
      { slug: "x", baseUrl: "https://api.x.ai/v1", api: "openai-completions", apiKey: "$SOME_SECRET" },
      { catalog: {}, fetchImpl, piListModels: noPi }
    );
    expect(calls).toBe(0);
    expect(r.notes.join(" ")).toMatch(/env\/command key references are not probed/);
  });

  test("a scoped-key probe respects PDF_MODEL_HOSTS; the operator key stays unrestricted", async () => {
    seed();
    const previous = process.env.PDF_MODEL_HOSTS;
    process.env.PDF_MODEL_HOSTS = "api.allowed.example";
    try {
      let calls = 0;
      const fetchImpl = async () => {
        calls++;
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      };
      const outside = await opsModelDetect(
        { slug: "x", baseUrl: "https://api.other.example/v1", api: "openai-completions", apiKey: "typed" },
        { catalog: {}, fetchImpl, piListModels: noPi, operator: false }
      );
      expect(calls).toBe(0);
      expect(outside.notes.join(" ")).toMatch(/outside PDF_MODEL_HOSTS/);

      // an existing provider's own host is allowed even when it is not listed:
      // the stored key already belongs to it
      const existing = await opsModelDetect(
        { slug: "glm-flash", providerId: "river" },
        { catalog: {}, fetchImpl, piListModels: noPi, operator: false }
      );
      expect(calls).toBe(1);
      expect(existing.sources).toContain("roster");

      await opsModelDetect(
        { slug: "x", baseUrl: "https://api.allowed.example/v1", api: "openai-completions", apiKey: "typed" },
        { catalog: {}, fetchImpl, piListModels: noPi, operator: false }
      );
      expect(calls).toBe(2);

      // the operator key is not constrained by the dashboard allowlist
      await opsModelDetect(
        { slug: "x", baseUrl: "https://api.other.example/v1", api: "openai-completions", apiKey: "typed" },
        { catalog: {}, fetchImpl, piListModels: noPi, operator: true }
      );
      expect(calls).toBe(3);
    } finally {
      if (previous === undefined) delete process.env.PDF_MODEL_HOSTS;
      else process.env.PDF_MODEL_HOSTS = previous;
    }
  });

  test("pi's model list is the last-resort fallback", async () => {
    const table = [
      "provider  model          context  max-out  thinking  images",
      "acme      unknown-model  200K     64K      yes       no",
    ].join("\n");
    const r = await opsModelDetect({ slug: "unknown-model" }, { catalog: {}, piListModels: async () => table });
    expect(r.sources).toEqual(["pi"]);
    expect(r.contextWindow).toBe(200000);
    expect(r.maxTokens).toBe(64000);
    expect(r.reasoning).toBe(true);
    expect(r.matched).toEqual({ provider: "acme", model: "unknown-model" });
  });

  test("a slug cannot inject pi flags", async () => {
    let calls = 0;
    const piListModels = async () => {
      calls++;
      return null;
    };
    for (const slug of ["--version", "-e=/tmp/x", "--extension=/tmp/x", "-e"]) {
      await expect(opsModelDetect({ slug }, { catalog: {}, piListModels })).rejects.toThrow(
        /model slug must be a single token/
      );
    }
    expect(calls).toBe(0);
  });

  test("a bad base URL is a note, not an aborted detection", async () => {
    const r = await opsModelDetect(
      { slug: "glm-5.3", baseUrl: "http://public.example/v1", api: "openai-completions", apiKey: "typed" },
      { catalog, piListModels: noPi, operator: true }
    );
    expect(r.contextWindow).toBe(131072);
    expect(r.sources).toContain("models.dev");
    expect(r.notes.join(" ")).toMatch(/provider probe skipped: .*https/);
  });

  test("a 3xx provider probe is not followed", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return new Response("", { status: 302, headers: { location: "https://attacker.example/models" } });
    };
    const r = await opsModelDetect(
      { slug: "x", baseUrl: "https://api.x.ai/v1", api: "openai-completions", apiKey: "typed" },
      { catalog: {}, fetchImpl, piListModels: noPi, operator: true }
    );
    expect(calls).toBe(1);
    expect(r.notes.join(" ")).toMatch(/redirected .*not followed/);
  });

  test("a roster reasoning:false is not given a catalog thinking map", async () => {
    const providers: any = baseProviders();
    providers.river.models = [{ id: "no-reason", reasoning: false, contextWindow: 1000 }];
    seed(providers);
    const r = await opsModelDetect(
      { slug: "no-reason", providerId: "river" },
      {
        catalog: {
          teamorouter: {
            name: "Team Router",
            models: {
              "no-reason": {
                id: "no-reason",
                reasoning: true,
                reasoning_options: [{ type: "effort", values: ["low", "high"] }],
                limit: { context: 9000, output: 8000 },
              },
            },
          },
        },
        piListModels: noPi,
      }
    );
    expect(r.reasoning).toBe(false);
    expect(r.thinkingLevelMap).toBeUndefined();
    expect(r.contextWindow).toBe(1000); // the roster still wins
  });

  test("concurrent cold detections share one catalog download", async () => {
    resetModelDetectionCache();
    let fetches = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchImpl = async () => {
      fetches++;
      await gate;
      return new Response(
        JSON.stringify({
          acme: { name: "Acme", models: { "cold-model": { id: "cold-model", limit: { context: 10, output: 5 } } } },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };
    const one = opsModelDetect({ slug: "cold-model" }, { fetchImpl, piListModels: noPi });
    const two = opsModelDetect({ slug: "cold-model" }, { fetchImpl, piListModels: noPi });
    release();
    const [a, b] = await Promise.all([one, two]);
    expect(fetches).toBe(1);
    expect(a.contextWindow).toBe(10);
    expect(b.contextWindow).toBe(10);
    resetModelDetectionCache();
  });

  test("an unknown slug is a clean miss, and a malformed slug is a 422", async () => {
    const r = await opsModelDetect({ slug: "nothing-like-this" }, { catalog, piListModels: noPi });
    expect(r.found).toBe(false);
    expect(r.notes.join(" ")).toMatch(/no models\.dev catalog match/);
    await expect(opsModelDetect({ slug: "bad slug" }, { catalog })).rejects.toThrow(/single token/);
    await expect(opsModelDetect({ slug: "" }, { catalog })).rejects.toThrow(/required/);
  });
});
