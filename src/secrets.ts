/**
 * Per-repo product secrets.
 *
 * A repo's own third-party credentials (a product's Stripe key, a private
 * registry token) are NOT the factory's secrets: they must never sit in
 * factoryd.env, where every tick child inherits them, and they must never
 * ride into a golden snapshot. They live in
 * state/repos/<slug>/secrets.env — 600, git-ignored, and deliberately absent
 * from the backup allowlist (bin/backup.ts REPO_FILES): a restore needs them
 * re-added, by design.
 *
 * Only the NAMES are declared in config.json (`secrets: [...]`); that list is
 * the readiness contract — intake refuses to claim while a declared name is
 * unset, status/doctor report the gap, and the lap never burns an attempt on
 * a product that cannot boot. Values are read once per stage spawn and
 * injected through the same channels that carry model keys (agentEnv for
 * host/compose, buildMachineEnvFile for machine lanes, the in-box scenario
 * prefix for machine scenarios). The file is truth for what gets injected:
 * a name set there but not declared in config still reaches the stage.
 *
 * The parse is line-oriented KEY=VALUE. Values may contain `=`; one pair of
 * matching surrounding quotes is stripped (the dashboard's key-file idiom).
 * Comments are full lines starting with `#`. A name that the factory itself
 * delivers (GITHUB_TOKEN, TINYFISH_API_KEY, …) or that would collide with
 * the machine driver's PDF_* plumbing is refused at write time.
 */
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RepoConfig } from "./types";

/** environment-variable shape (POSIX allows more; this is deliberately strict) */
export const SECRET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The runtime/plumbing names the factory controls. The overlay is applied
 *  AFTER the allowlist/forced exports, so a secret named PATH, HOME,
 *  NODE_OPTIONS or PYTHONPATH would replace what the stage itself runs with
 *  — this is a TYPO GUARD, not a security boundary (the operator writes the
 *  file); it catches the accidental name, not a determined author. */
export const PLUMBING_SECRET_NAMES: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "PWD",
  "ENV",
  "BASH_ENV",
  // shell/interpreter knobs: a typo here changes what code the stage runs
  "NODE_OPTIONS",
  "NODE_PATH",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "RUBYOPT",
  "PERL5OPT",
];

/** The driver's protocol and env-file internals: PDF_* is emitted by the
 *  machine driver, PI_* configures the in-box pi, GIT_CONFIG_* carries the
 *  factory git identity, LD_* can preload. `GIT_` as a whole is NOT reserved:
 *  GIT_LFS_TOKEN is a legitimate product credential (review round 3). */
export const PLUMBING_SECRET_PREFIXES: readonly string[] = ["PDF_", "PI_", "GIT_CONFIG_", "LD_"];

/** Factory-delivered/denied secrets: the forced channels would fight them. */
export const FACTORY_SECRET_NAMES: readonly string[] = [
  "FACTORY_API_KEY",
  "DARK_FACTORY_LAPTOP_KEY",
  "DOCKER_PAT",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "TINYFISH_API_KEY",
];

/** Every reserved name, for callers that only need the boolean. */
export const RESERVED_SECRET_NAMES: readonly string[] = [...FACTORY_SECRET_NAMES, ...PLUMBING_SECRET_NAMES];

export const RESERVED_SECRET_PREFIXES: readonly string[] = PLUMBING_SECRET_PREFIXES;

export type ReservedSecretReason = "factory-secret" | "runtime-plumbing";

/** Why a name is refused, so the error names the right rule: a
 *  `GIT_LFS_TOKEN`-style refusal must not read as "the factory delivers
 *  this". Null = allowed. */
export function reservedSecretReason(name: string): ReservedSecretReason | null {
  if (FACTORY_SECRET_NAMES.includes(name)) return "factory-secret";
  if (PLUMBING_SECRET_NAMES.includes(name)) return "runtime-plumbing";
  if (PLUMBING_SECRET_PREFIXES.some((p) => name.startsWith(p))) return "runtime-plumbing";
  return null;
}

export function isReservedSecretName(name: string): boolean {
  return reservedSecretReason(name) !== null;
}

export function secretsPath(stateDir: string, slug: string): string {
  return join(stateDir, "repos", slug, "secrets.env");
}

function parseLine(raw: string): { name: string; value: string } | null {
  const line = raw.trim();
  if (!line || line.startsWith("#")) return null;
  const eq = line.indexOf("=");
  if (eq <= 0) throw new Error(`expected KEY=VALUE (comments start with #)`);
  const name = line.slice(0, eq).trim();
  if (!SECRET_NAME_RE.test(name)) throw new Error(`"${name}" is not an environment-variable name`);
  const reserved = reservedSecretReason(name);
  if (reserved === "factory-secret")
    throw new Error(`"${name}" is delivered by the factory itself and cannot be a repo secret`);
  if (reserved === "runtime-plumbing")
    throw new Error(`"${name}" is stage runtime plumbing the factory controls — pick another name`);
  let value = line.slice(eq + 1).trim();
  // one pair of matching surrounding quotes, like bin/dashboard.ts's key-file
  // reader — `KEY="a b"` and `KEY='a b'` both mean `a b`
  if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
    value = value.slice(1, -1);
  }
  return { name, value };
}

/** Strict parse for the write path: any malformed, duplicated or reserved
 *  line rejects the whole upload (a half-written file would silently drop a
 *  credential and burn laps on an unauthenticated product). */
export function parseSecretsFile(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  content.split(/\r?\n/).forEach((raw, i) => {
    try {
      const p = parseLine(raw);
      if (!p) return;
      if (out[p.name] !== undefined) throw new Error(`duplicate name "${p.name}"`);
      out[p.name] = p.value;
    } catch (e: any) {
      throw new Error(`line ${i + 1}: ${e.message}`);
    }
  });
  return out;
}

/** Lenient read for the inject path: a hand-edited file with one bad line
 *  must not crash a lap. The good entries still ride; the declared-name gate
 *  and the writer's strict parse are what surface the damage. */
export function readRepoSecrets(stateDir: string, slug: string): Record<string, string> {
  const path = secretsPath(stateDir, slug);
  if (!existsSync(path)) return {};
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  for (const raw of content.split(/\r?\n/)) {
    try {
      const p = parseLine(raw);
      if (p) out[p.name] = p.value;
    } catch {
      // skip the bad line; the strict write path would have refused it
    }
  }
  return out;
}

/** Validate + write the whole file atomically (tmp + rename), mode 600 so
 *  the factory user is the only reader. Returns the parsed names only —
 *  never the values.
 *
 *  The validated ORIGINAL text is stored, not a re-render of the parsed
 *  values: parseLine trims and strips one pair of surrounding quotes, so
 *  re-serializing corrupts values that legitimately start+end with quotes
 *  (`B='"quoted"'` would be written back as `B="quoted"` and read as
 *  `quoted`). Storing the original makes read-back byte-identical to the
 *  validated parse; comments and ordering survive too. */
export function writeRepoSecrets(stateDir: string, slug: string, content: string): { path: string; names: string[] } {
  const values = parseSecretsFile(content); // throws with the line number
  const dir = join(stateDir, "repos", slug);
  if (!existsSync(join(dir, "config.json"))) throw new Error(`repo ${slug} is not onboarded`);
  const path = secretsPath(stateDir, slug);
  const tmp = `${path}.candidate-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, content === "" || content.endsWith("\n") ? content : content + "\n", { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600); // writeFileSync's mode is masked by umask
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return { path, names: Object.keys(values) };
}

/** The readiness view: declared names, which are set, which are missing.
 *  Present AND non-empty = set (an empty value would export an unusable
 *  credential, so it counts as missing). Names only — never values. */
export function secretsStatus(cfg: RepoConfig, stateDir: string): {
  path: string;
  expected: string[];
  set: string[];
  missing: string[];
} {
  const expected = [...new Set(cfg.secrets ?? [])];
  const values = readRepoSecrets(stateDir, cfg.slug);
  const set = Object.keys(values).filter((n) => values[n] !== "");
  return {
    path: secretsPath(stateDir, cfg.slug),
    expected,
    set,
    missing: expected.filter((n) => !values[n]),
  };
}

/** Declared-but-unset names — the intake gate. Empty when the repo declares
 *  nothing (secrets are opt-in per repo). */
export function missingSecrets(cfg: RepoConfig, stateDir: string): string[] {
  return secretsStatus(cfg, stateDir).missing;
}

/** Render `export KEY=<quoted>` lines for the machine channels. Empty values
 *  are skipped — every other channel (agentEnv, buildMachineEnvFile, the
 *  compose flags) treats an empty value as unset, and an in-box `K=''`
 *  would disagree with them (review round 3). The quoting function is the
 *  caller's (machine.ts/scenario.ts use escapeSh) so this module stays free
 *  of a circular import. */
export function renderSecretExports(values: Record<string, string>, quote: (s: string) => string): string {
  return Object.entries(values)
    .filter(([, v]) => v !== "")
    .map(([k, v]) => `export ${k}=${quote(v)}`)
    .join("\n");
}
