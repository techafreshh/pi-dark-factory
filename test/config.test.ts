import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRepoConfig, parseModelString, parseRepoConfig, resolveModels } from "../src/config";
import type { RepoConfig } from "../src/types";

const cfg = (models: any): RepoConfig => ({
  repo: "acme/app",
  slug: "app",
  default_branch: "main",
  attempts: 3,
  merge: { method: "squash", required_checks: [], ci_grace_seconds: 600, delete_branch: true },
  models,
  timeouts: { stage_minutes: 30, checks_minutes: 30, readiness_seconds: 120, probe_ms: 10000 },
  scenario: { ports: [] },
  skip_labels: [],
  env: {
    mode: "host",
    compose_file: "docker-compose.yml",
    service: "worker",
    image: "ubuntu:24.04",
    pass_env: [],
    instabox: {
      api_base: "https://api.instabox.sh",
      api_key_env: "INSTABOX_API_KEY",
      template: "basic",
      snapshot: "",
      repo_dir: "/data/repo",
      bake: "",
    },
  },
  pi: {
    binary: "pi",
    tools: ["read"],
    plan_tools: ["read"],
    extra_args: [],
  },
});

describe("parseModelString", () => {
  test("parses provider/model:thinking", () => {
    expect(parseModelString("zai/glm-5.3:high")).toEqual({
      provider: "zai",
      model: "glm-5.3",
      thinking: "high",
    });
  });
  test("parses provider/model", () => {
    expect(parseModelString("deepseek/deepseek-flash")).toEqual({
      provider: "deepseek",
      model: "deepseek-flash",
    });
  });
  test("rejects strings without a provider", () => {
    expect(() => parseModelString("glm-5.3")).toThrow();
    expect(() => parseModelString("/glm")).toThrow();
    expect(() => parseModelString("zai/")).toThrow();
  });
});

describe("resolveModels", () => {
  test("stage entries inherit unspecified fields from default", () => {
    const models = resolveModels(
      cfg({ default: { provider: "zai", model: "glm-5.3", thinking: "high" }, implement: { provider: "deepseek" } }),
      "implement"
    );
    expect(models.base).toEqual({ provider: "deepseek", model: "glm-5.3", thinking: "high" });
  });
  test("stage fallback overrides default fallback", () => {
    const models = resolveModels(
      cfg({
        default: { provider: "a", model: "m", fallback: ["x/y"] },
        implement: { fallback: ["p/q:low", "r/s"] },
      }),
      "implement"
    );
    expect(models.fallback.map((m) => `${m.provider}/${m.model}`)).toEqual(["p/q", "r/s"]);
  });
  test("throws when the base model is undefined", () => {
    expect(() => resolveModels(cfg({ default: { thinking: "low" } }), "plan")).toThrow(/provider and model/);
  });
  test("a thinking suffix baked into model is normalized to the thinking field", () => {
    // kvstore onboarding: "acme/glm:high" went to the provider verbatim and
    // failed as unknown-model — config.ts strips and lifts it instead
    const models = resolveModels(cfg({ default: { provider: "river", model: "zai-org/GLM-5.3-Flash:max" } }), "plan");
    expect(models.base.model).toBe("zai-org/GLM-5.3-Flash");
    expect(models.base.thinking).toBe("max");
  });
  test("explicit thinking wins over a baked-in suffix; unknown suffixes stay in the model", () => {
    const lo = resolveModels(cfg({ default: { provider: "a", model: "m:high", thinking: "low" } }), "plan");
    expect(lo.base.model).toBe("m");
    expect(lo.base.thinking).toBe("low");
    const odd = resolveModels(cfg({ default: { provider: "a", model: "weird-model:flavor" } }), "plan");
    expect(odd.base.model).toBe("weird-model:flavor"); // not a thinking level — left alone
    expect(odd.base.thinking).toBeUndefined();
  });
  test("a dotted string for a stage entry throws with the object-form hint", () => {
    expect(() =>
      resolveModels(cfg({ default: { provider: "a", model: "m" }, plan: "river/x:low" as any }), "plan")
    ).toThrow(/must be an object/);
  });
});

describe("merge.ci_grace_seconds", () => {
  const raw = (merge: any) => ({ repo: "acme/app", models: { default: { provider: "zai", model: "glm" } }, merge });
  test("defaults to 600s (the old hard-coded 240s was too short for the Actions queue)", () => {
    expect(parseRepoConfig(raw({}), "test").merge.ci_grace_seconds).toBe(600);
  });
  test("accepts a per-repo override and rejects junk at write time", () => {
    expect(parseRepoConfig(raw({ ci_grace_seconds: 1200 }), "test").merge.ci_grace_seconds).toBe(1200);
    for (const bad of [-1, 1.5, 3601, "600"])
      expect(() => parseRepoConfig(raw({ ci_grace_seconds: bad }), "test")).toThrow(/ci_grace_seconds/);
  });
});

describe("quality structure budgets", () => {
  const raw = (quality: any) => ({ repo: "acme/app", models: { default: { provider: "zai", model: "glm" } }, quality });

  test("defaults are the fleet policy and an explicit empty exempt list stays empty", () => {
    const q = parseRepoConfig(raw(undefined), "test").quality!;
    expect(q.enabled).toBe(true);
    expect(q.soft_file_lines).toBe(400);
    expect(q.max_file_lines).toBe(800);
    expect(q.max_new_file_lines).toBe(800);
    expect(q.max_test_lines).toBe(1500);
    expect(q.exempt!.length).toBeGreaterThan(10);
    expect(parseRepoConfig(raw({ exempt: [] }), "test").quality!.exempt).toEqual([]);
  });

  test("accepts per-repo overrides and rejects junk at write time", () => {
    const q = parseRepoConfig(raw({ max_file_lines: 500, soft_file_lines: 200 }), "test").quality!;
    expect(q.max_file_lines).toBe(500);
    expect(q.soft_file_lines).toBe(200);
    for (const bad of [
      { max_file_lines: 0 },
      { max_file_lines: "800" },
      { soft_file_lines: 1000, max_file_lines: 800 },
      { exempt: "src/**" },
      { exempt: ["ok", ""] },
      { enabled: "true" },
    ])
      expect(() => parseRepoConfig(raw(bad), "test")).toThrow(/quality/);
  });

  test("quality must be a plain object; null resets to defaults", () => {
    for (const bad of ["no", "false", 123, true, []])
      expect(() => parseRepoConfig(raw(bad), "test")).toThrow(/quality/);
    const reset = parseRepoConfig(raw(null), "test").quality!;
    expect(reset.enabled).toBe(true);
    expect(reset.max_file_lines).toBe(800);
  });
});

describe("loadRepoConfig", () => {
  test("fills defaults and validates", () => {
    const dir = mkdtempSync(join(tmpdir(), "pdfcfg-"));
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ repo: "acme/app", models: { default: { provider: "zai", model: "glm" } } }));
    const loaded = loadRepoConfig(path);
    expect(loaded.slug).toBe("app");
    expect(loaded.attempts).toBe(3);
    expect(loaded.merge.method).toBe("squash");
    expect(loaded.timeouts.stage_minutes).toBe(60);
    expect(loaded.pi.tools.length).toBeGreaterThan(3);
  });
  test("rejects a malformed repo", () => {
    const dir = mkdtempSync(join(tmpdir(), "pdfcfg-"));
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ repo: "not-a-repo" }));
    expect(() => loadRepoConfig(path)).toThrow(/owner\/name/);
  });
});

describe("loadRepoConfig ui key", () => {
  test("ui defaults enabled/enforce/visual_gate TRUE and validates every boolean", () => {
    const dir = mkdtempSync(join(tmpdir(), "pdfcfg-"));
    const path = join(dir, "config.json");
    const base = { repo: "acme/app", models: { default: { provider: "zai", model: "glm" } } };
    writeFileSync(path, JSON.stringify(base));
    expect(loadRepoConfig(path).ui).toEqual({ enabled: true, enforce: true, visual_gate: true });
    writeFileSync(path, JSON.stringify({ ...base, ui: { enabled: false } }));
    expect(loadRepoConfig(path).ui!.enabled).toBe(false); // explicit opt-out still wins
    expect(loadRepoConfig(path).ui!.enforce).toBe(true);
    writeFileSync(path, JSON.stringify({ ...base, ui: { enforce: false, visual_gate: false } }));
    expect(loadRepoConfig(path).ui).toEqual({ enabled: true, enforce: false, visual_gate: false });
    for (const key of ["enabled", "enforce", "visual_gate"]) {
      writeFileSync(path, JSON.stringify({ ...base, ui: { [key]: "no" } }));
      expect(() => loadRepoConfig(path)).toThrow(new RegExp(`ui\\.${key} must be true or false`));
    }
  });
});

describe("loadRepoConfig trusted_authors", () => {
  test("defaults to an empty list (owner + factory login only) and rejects anything but logins", () => {
    const dir = mkdtempSync(join(tmpdir(), "pdfcfg-"));
    const path = join(dir, "config.json");
    const base = { repo: "acme/app", models: { default: { provider: "zai", model: "glm" } } };
    writeFileSync(path, JSON.stringify(base));
    expect(loadRepoConfig(path).trusted_authors).toEqual([]);
    writeFileSync(path, JSON.stringify({ ...base, trusted_authors: ["alice", "bob-2"] }));
    expect(loadRepoConfig(path).trusted_authors).toEqual(["alice", "bob-2"]);
    for (const bad of ["alice", [""], ["two words"], [42], { alice: true }]) {
      writeFileSync(path, JSON.stringify({ ...base, trusted_authors: bad }));
      expect(() => loadRepoConfig(path)).toThrow(/trusted_authors must be an array of GitHub logins/);
    }
  });
});

describe("loadRepoConfig limits", () => {
  test("daily_attempts defaults to 60, 0 turns the ceiling off, anything else is rejected", () => {
    const dir = mkdtempSync(join(tmpdir(), "pdfcfg-"));
    const path = join(dir, "config.json");
    const base = { repo: "acme/app", models: { default: { provider: "zai", model: "glm" } } };
    writeFileSync(path, JSON.stringify(base));
    expect(loadRepoConfig(path).limits!.daily_attempts).toBe(60);
    writeFileSync(path, JSON.stringify({ ...base, limits: { daily_attempts: 0 } }));
    expect(loadRepoConfig(path).limits!.daily_attempts).toBe(0);
    for (const bad of [-1, 2.5, "10", null]) {
      writeFileSync(path, JSON.stringify({ ...base, limits: { daily_attempts: bad } }));
      expect(() => loadRepoConfig(path)).toThrow(/limits.daily_attempts must be a whole number/);
    }
  });

  test("daily_cost_usd defaults to 0 (off) and rejects negatives/non-numbers", () => {
    const dir = mkdtempSync(join(tmpdir(), "pdfcfg-"));
    const path = join(dir, "config.json");
    const base = { repo: "acme/app", models: { default: { provider: "zai", model: "glm" } } };
    writeFileSync(path, JSON.stringify(base));
    expect(loadRepoConfig(path).limits!.daily_cost_usd).toBe(0);
    writeFileSync(path, JSON.stringify({ ...base, limits: { daily_cost_usd: 12.5 } }));
    expect(loadRepoConfig(path).limits!.daily_cost_usd).toBe(12.5);
    for (const bad of [-1, "10", null, Infinity]) {
      writeFileSync(path, JSON.stringify({ ...base, limits: { daily_cost_usd: bad } }));
      expect(() => loadRepoConfig(path)).toThrow(/limits.daily_cost_usd must be a non-negative number/);
    }
  });
});

describe("loadRepoConfig scheduling", () => {
  const dir = mkdtempSync(join(tmpdir(), "pdfcfg-"));
  const path = join(dir, "config.json");
  const base = { repo: "acme/app", models: { default: { provider: "zai", model: "glm" } } };
  const load = (extra: any) => {
    writeFileSync(path, JSON.stringify({ ...base, ...extra }));
    return loadRepoConfig(path);
  };

  test("defaults: serial, normal priority, no spill, 3 lanes", () => {
    expect(load({}).scheduling).toEqual({ priority: "normal", spill_over: false, parallel: false, max_lanes: 3 });
  });

  test("a partial block merges over the defaults", () => {
    const s = load({ env: { mode: "boxd" }, scheduling: { parallel: true, priority: "high" } }).scheduling!;
    expect(s).toEqual({ priority: "high", spill_over: false, parallel: true, max_lanes: 3 });
  });

  test("bad shapes fail fast with the field named", () => {
    expect(() => load({ scheduling: { priority: "urgent" } })).toThrow(/scheduling.priority must be/);
    expect(() => load({ scheduling: { parallel: "true" } })).toThrow(/scheduling.parallel must be true or false/);
    expect(() => load({ scheduling: { spill_over: 1 } })).toThrow(/scheduling.spill_over must be true or false/);
    for (const bad of [0, 11, 2.5, "3"]) {
      expect(() => load({ env: { mode: "boxd" }, scheduling: { max_lanes: bad } })).toThrow(/scheduling.max_lanes must be a whole number from 1 to 10/);
    }
  });

  test("parallel and spill-over need a machine mode", () => {
    expect(() => load({ scheduling: { parallel: true } })).toThrow(/parallel requires a machine env\.mode/);
    expect(() => load({ env: { mode: "compose" }, scheduling: { spill_over: true } })).toThrow(/spill_over requires a machine env\.mode/);
    expect(() => load({ env: { mode: "host" }, scheduling: { spill_over: true } })).toThrow(/spill_over requires a machine env\.mode/);
  });

  test("spill-over is accepted on every machine mode — the cross-platform blocks all carry defaults", () => {
    // every machine block (repo_dir + a snapshot token) is merged in by the
    // defaults, so a spill target's absence is discovered at machine-create
    // time, loudly, instead of by a config gate that would need updating for
    // every new platform
    for (const mode of ["instabox", "boxd", "daytona", "e2b", "instavm", "docker-cloud"]) {
      expect(load({ env: { mode }, scheduling: { spill_over: true } }).scheduling!.spill_over).toBe(true);
    }
    // the merged config still exposes the platform blocks for the operator to
    // point at their own snapshot instead of the fleet default
    const cfg = load({ env: { mode: "instabox", scheduling: { spill_over: true } } });
    expect(cfg.env.daytona!.repo_dir).toBe("/home/daytona/repo");
    expect(cfg.env.e2b!.snapshot).toBe(""); // unset until baked, like instabox
    expect(cfg.env.instavm!.api_base).toBe("https://api.instavm.io");
    expect(cfg.env.docker_cloud!.repo_dir).toBe("/home/agent/workspace/repo");
  });
});

describe("parseRepoConfig secrets (product credential NAMES only)", () => {
  const raw = (secrets: unknown) => ({
    repo: "acme/app",
    models: { default: { provider: "zai", model: "glm-5.3" } },
    secrets,
  });

  test("accepts an array of env-var names and defaults to empty", () => {
    expect(parseRepoConfig(raw(["STRIPE_KEY", "RESEND_KEY"]), "t").secrets).toEqual(["STRIPE_KEY", "RESEND_KEY"]);
    expect(parseRepoConfig(raw(undefined), "t").secrets).toEqual([]);
    const parsed = parseRepoConfig(raw(undefined), "t");
    expect(parsed.secrets).toEqual([]);
  });

  test("rejects non-arrays, non-strings and non-env-var-shaped names", () => {
    expect(() => parseRepoConfig(raw("STRIPE_KEY"), "t")).toThrow(/config secrets must be an array of environment-variable names/);
    expect(() => parseRepoConfig(raw([42]), "t")).toThrow(/config secrets must be an array/);
    expect(() => parseRepoConfig(raw(["BAD NAME"]), "t")).toThrow(/config secrets must be an array/);
    expect(() => parseRepoConfig(raw(["sk_live_secret=1"]), "t")).toThrow(/config secrets must be an array/);
  });

  test("secrets_stages defaults to implement + acceptance and validates", () => {
    const base = { repo: "acme/app", models: { default: { provider: "zai", model: "glm-5.3" } } };
    expect(parseRepoConfig(base, "t").secrets_stages).toEqual(["implement", "acceptance"]);
    expect(parseRepoConfig({ ...base, secrets_stages: ["plan", "implement"] }, "t").secrets_stages).toEqual(["plan", "implement"]);
    expect(parseRepoConfig({ ...base, secrets_stages: ["plan", "plan"] }, "t").secrets_stages).toEqual(["plan"]);
    expect(() => parseRepoConfig({ ...base, secrets_stages: "plan" }, "t")).toThrow(/secrets_stages/);
    expect(() => parseRepoConfig({ ...base, secrets_stages: ["deploy"] }, "t")).toThrow(/secrets_stages/);
  });

  test("rejects names the factory delivers itself", () => {
    expect(() => parseRepoConfig(raw(["GITHUB_TOKEN"]), "t")).toThrow(/must not declare GITHUB_TOKEN/);
    expect(() => parseRepoConfig(raw(["PDF_L_ENV", "STRIPE_KEY"]), "t")).toThrow(/must not declare PDF_L_ENV/);
  });

  test("rejects process/runtime plumbing names — a secret must not hijack the stage", () => {
    expect(() => parseRepoConfig(raw(["PATH"]), "t")).toThrow(/must not declare PATH/);
    expect(() => parseRepoConfig(raw(["BASH_ENV"]), "t")).toThrow(/must not declare BASH_ENV/);
    expect(() => parseRepoConfig(raw(["GIT_CONFIG_COUNT"]), "t")).toThrow(/must not declare GIT_CONFIG_COUNT/);
  });
});
