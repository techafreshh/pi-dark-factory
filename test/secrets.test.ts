import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isReservedSecretName,
  missingSecrets,
  parseSecretsFile,
  readRepoSecrets,
  renderSecretExports,
  secretsPath,
  secretsStatus,
  writeRepoSecrets,
} from "../src/secrets";
import type { RepoConfig } from "../src/types";

const cfg = (secrets?: string[]): RepoConfig => ({
  repo: "acme/app",
  slug: "app",
  default_branch: "main",
  attempts: 3,
  merge: { method: "squash", required_checks: [], ci_grace_seconds: 600, delete_branch: true },
  models: { default: { provider: "x", model: "y" } },
  timeouts: { stage_minutes: 30, checks_minutes: 30, readiness_seconds: 10, probe_ms: 1000 },
  scenario: { ports: [] },
  skip_labels: [],
  ...(secrets ? { secrets } : {}),
  pi: { binary: "pi", tools: ["read"], plan_tools: ["read"], extra_args: [] },
  env: {
    mode: "host",
    compose_file: "docker-compose.yml",
    service: "worker",
    image: "ubuntu:24.04",
    pass_env: [],
    instabox: { api_base: "x", api_key_env: "x", template: "x", snapshot: "", repo_dir: "/r", bake: "" },
  },
});

function stateWithRepo(slug = "app"): string {
  const state = mkdtempSync(join(tmpdir(), "pdf-secrets-"));
  mkdirSync(join(state, "repos", slug), { recursive: true });
  writeFileSync(join(state, "repos", slug, "config.json"), JSON.stringify({ repo: "acme/app" }));
  return state;
}

describe("parseSecretsFile (strict write path)", () => {
  test("comments and blank lines skip; quotes strip; values may contain = and #", () => {
    expect(
      parseSecretsFile(
        [
          "# product credentials",
          "",
          "STRIPE_KEY=sk_live_123",
          'QUOTED="a b c"',
          "SINGLE='x y'",
          "URL=https://x.test/?a=1&b=2",
          "HASH=a#b",
          "EMPTY=",
        ].join("\n")
      )
    ).toEqual({
      STRIPE_KEY: "sk_live_123",
      QUOTED: "a b c",
      SINGLE: "x y",
      URL: "https://x.test/?a=1&b=2",
      HASH: "a#b",
      EMPTY: "",
    });
  });

  test("duplicate names reject with the line number", () => {
    expect(() => parseSecretsFile("A=1\nA=2\n")).toThrow(/line 2: duplicate name "A"/);
  });

  test("non-env-var names reject", () => {
    expect(() => parseSecretsFile("9BAD=x\n")).toThrow(/line 1: "9BAD" is not an environment-variable name/);
    expect(() => parseSecretsFile("BAD NAME=x\n")).toThrow(/line 1:/);
  });

  test("lines without KEY=VALUE reject", () => {
    expect(() => parseSecretsFile("JUSTAWORD\n")).toThrow(/line 1: expected KEY=VALUE/);
  });

  test("names the factory delivers itself reject with the delivered-secret reason", () => {
    for (const name of ["GITHUB_TOKEN", "GH_TOKEN", "TINYFISH_API_KEY", "FACTORY_API_KEY", "DOCKER_PAT"]) {
      expect(isReservedSecretName(name)).toBe(true);
      expect(() => parseSecretsFile(`${name}=x\n`)).toThrow(/delivered by the factory itself/);
    }
    expect(isReservedSecretName("STRIPE_KEY")).toBe(false);
  });

  test("process/runtime plumbing names reject with the plumbing reason — the overlay would hijack the stage", () => {
    for (const name of [
      "PATH",
      "HOME",
      "USER",
      "SHELL",
      "PWD",
      "ENV",
      "BASH_ENV",
      "NODE_OPTIONS",
      "NODE_PATH",
      "PYTHONPATH",
      "PYTHONSTARTUP",
      "RUBYOPT",
      "PERL5OPT",
      "LD_PRELOAD",
      "PI_BIN",
      "PDF_L_ENV",
      "GIT_CONFIG_COUNT",
    ]) {
      expect(isReservedSecretName(name)).toBe(true);
      // the message names the right rule: a plumbing refusal must not read
      // as "the factory delivers this" (review round 3)
      expect(() => parseSecretsFile(`${name}=x\n`)).toThrow(/runtime plumbing the factory controls/);
    }
  });

  test("GIT_LFS_TOKEN is a legitimate product credential — only GIT_CONFIG_ is plumbing", () => {
    expect(isReservedSecretName("GIT_LFS_TOKEN")).toBe(false);
    expect(parseSecretsFile("GIT_LFS_TOKEN=abc\n")).toEqual({ GIT_LFS_TOKEN: "abc" });
  });
});

describe("writeRepoSecrets (atomic, 600, values never echoed)", () => {
  test("writes a 600-mode file and returns names only; the validated original text is preserved", () => {
    const state = stateWithRepo();
    const content = 'STRIPE_KEY="sk_live_1"\nEMPTY=\n';
    const r = writeRepoSecrets(state, "app", content);
    expect(r.names.sort()).toEqual(["EMPTY", "STRIPE_KEY"]);
    expect(r).not.toHaveProperty("values");
    const path = secretsPath(state, "app");
    expect(r.path).toBe(path);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    // stored verbatim: re-rendering parsed values would silently rewrite
    // quoted values (review finding — round-trip corruption)
    expect(readFileSync(path, "utf8")).toBe(content);
    rmSync(state, { recursive: true, force: true });
  });

  test("round-trips values that start and end with quotes (the review's corruption case)", () => {
    const state = stateWithRepo();
    const content = `A='"quoted"'\nB="'single'"\nC="j v"\n`;
    const before = parseSecretsFile(content);
    writeRepoSecrets(state, "app", content);
    expect(readRepoSecrets(state, "app")).toEqual(before);
    expect(readRepoSecrets(state, "app")).toEqual({ A: '"quoted"', B: "'single'", C: "j v" });
    // a second write of the stored text is stable
    const stored = readFileSync(secretsPath(state, "app"), "utf8");
    writeRepoSecrets(state, "app", stored);
    expect(readRepoSecrets(state, "app")).toEqual(before);
    rmSync(state, { recursive: true, force: true });
  });

  test("a rejected upload writes nothing (no half-written file)", () => {
    const state = stateWithRepo();
    expect(() => writeRepoSecrets(state, "app", "OK=1\nBAD LINE\n")).toThrow(/line 2/);
    expect(existsSync(secretsPath(state, "app"))).toBe(false);
    rmSync(state, { recursive: true, force: true });
  });

  test("an un-onboarded repo rejects", () => {
    const state = mkdtempSync(join(tmpdir(), "pdf-secrets-"));
    expect(() => writeRepoSecrets(state, "ghost", "A=1\n")).toThrow(/not onboarded/);
    rmSync(state, { recursive: true, force: true });
  });

  test("empty content clears the file (valid: no secrets)", () => {
    const state = stateWithRepo();
    writeRepoSecrets(state, "app", "A=1\n");
    expect(writeRepoSecrets(state, "app", "").names).toEqual([]);
    expect(readFileSync(secretsPath(state, "app"), "utf8")).toBe("");
    rmSync(state, { recursive: true, force: true });
  });
});

describe("readRepoSecrets / missingSecrets / secretsStatus", () => {
  test("missing file = no secrets; declared names are then all missing", () => {
    const state = stateWithRepo();
    expect(readRepoSecrets(state, "app")).toEqual({});
    expect(missingSecrets(cfg(["STRIPE_KEY", "RESEND_KEY"]), state)).toEqual(["STRIPE_KEY", "RESEND_KEY"]);
    rmSync(state, { recursive: true, force: true });
  });

  test("present and non-empty = set; empty value counts as missing", () => {
    const state = stateWithRepo();
    writeRepoSecrets(state, "app", "STRIPE_KEY=sk_live_1\nRESEND_KEY=\n");
    const c = cfg(["STRIPE_KEY", "RESEND_KEY"]);
    expect(missingSecrets(c, state)).toEqual(["RESEND_KEY"]);
    const s = secretsStatus(c, state);
    expect(s.set).toEqual(["STRIPE_KEY"]);
    expect(s.expected).toEqual(["STRIPE_KEY", "RESEND_KEY"]);
    expect(JSON.stringify(s)).not.toContain("sk_live_1"); // values never in the status view
    rmSync(state, { recursive: true, force: true });
  });

  test("a hand-edited file with one bad line keeps the parseable entries (never crashes a lap)", () => {
    const state = stateWithRepo();
    mkdirSync(join(state, "repos", "app"), { recursive: true });
    writeFileSync(secretsPath(state, "app"), "GOOD=1\nNOT A LINE\nALSO_GOOD=2\n");
    chmodSync(secretsPath(state, "app"), 0o600);
    expect(readRepoSecrets(state, "app")).toEqual({ GOOD: "1", ALSO_GOOD: "2" });
    rmSync(state, { recursive: true, force: true });
  });

  test("a repo declaring nothing is never gated, even with entries in the file", () => {
    const state = stateWithRepo();
    writeRepoSecrets(state, "app", "SOMETHING=1\n");
    expect(missingSecrets(cfg([]), state)).toEqual([]);
    expect(missingSecrets(cfg(), state)).toEqual([]);
    // the file is truth for injection: undeclared entries still ride
    expect(readRepoSecrets(state, "app").SOMETHING).toBe("1");
    rmSync(state, { recursive: true, force: true });
  });

  test("per-repo isolation: another slug's file is invisible", () => {
    const state = stateWithRepo();
    writeRepoSecrets(state, "app", "STRIPE_KEY=sk_app\n");
    expect(readRepoSecrets(state, "other")).toEqual({});
    rmSync(state, { recursive: true, force: true });
  });
});

describe("renderSecretExports", () => {
  test("emits one escaped export line per secret", () => {
    const lines = renderSecretExports({ A: "x y", B: "q'z" }, (s) => `'${s.replace(/'/g, `'\\''`)}'`);
    expect(lines).toBe("export A='x y'\nexport B='q'\\''z'");
  });

  test("empty values are skipped — every channel treats empty as unset (review round 3)", () => {
    expect(renderSecretExports({ A: "1", EMPTY: "" }, (s) => `'${s}'`)).toBe("export A='1'");
    expect(renderSecretExports({ EMPTY: "" }, (s) => `'${s}'`)).toBe("");
  });
});
