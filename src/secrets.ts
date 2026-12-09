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
 * prefix for machine scenarios). CONFIG IS THE CONTRACT: only declared names
 * are injected (an undeclared line is status-visible but never reaches a
 * stage), and agent stages are scoped by `secrets_stages` (default implement
 * + acceptance; plan/review get none). Scenarios always get the declared
 * values because they run the product.
 *
 * The parse is line-oriented KEY=VALUE. Values may contain `=`; one pair of
 * matching surrounding quotes is stripped (the dashboard's key-file idiom).
 * Comments are full lines starting with `#`. A name that the factory itself
 * delivers (GITHUB_TOKEN, TINYFISH_API_KEY, …) or that would collide with
 * the machine driver's PDF_* plumbing is refused at write time.
 */
import {
  chmodSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { RepoConfig, StageName } from "./types";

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

/** The agent stages that may receive product secrets. Scenarios always get
 *  them (they run the product); plan/review are read-only analysis and are
 *  excluded by default so a stray `printenv` or a prompt-injected exfiltration
 *  never holds a credential. A repo whose planner genuinely needs one opts in
 *  with `secrets_stages`. */
export const AGENT_SECRET_STAGES = ["plan", "implement", "review", "acceptance"] as const;
export type AgentSecretStage = (typeof AGENT_SECRET_STAGES)[number];
export const DEFAULT_SECRET_STAGES: AgentSecretStage[] = ["implement", "acceptance"];

export function secretStagesFor(cfg: RepoConfig): AgentSecretStage[] {
  const configured = (cfg.secrets_stages ?? DEFAULT_SECRET_STAGES) as string[];
  return configured.filter((stage): stage is AgentSecretStage =>
    (AGENT_SECRET_STAGES as readonly string[]).includes(stage)
  );
}

/** CONFIG IS THE CONTRACT: only names declared in `secrets` reach a stage.
 *  A line an operator left in the file but never declared is visible in the
 *  dashboard's status (and can be removed there) but is not injected. */
export function readDeclaredRepoSecrets(stateDir: string, cfg: RepoConfig): Record<string, string> {
  const declared = new Set(cfg.secrets ?? []);
  if (declared.size === 0) return {};
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(readRepoSecrets(stateDir, cfg.slug))) {
    if (declared.has(name)) out[name] = value;
  }
  return out;
}

/** The per-stage view: `{}` for a read-only/undeclared stage, the declared
 *  values otherwise. */
export function readAgentSecrets(stateDir: string, cfg: RepoConfig, stage: StageName): Record<string, string> {
  return secretStagesFor(cfg).includes(stage as AgentSecretStage) ? readDeclaredRepoSecrets(stateDir, cfg) : {};
}

/** Names whose live value appears verbatim in `text`. Values shorter than
 *  `minLength` are skipped (a 4-char token would match everywhere); the
 *  caller gets NAMES only and must never echo a value. */
export function findSecretValues(
  text: string,
  values: Record<string, string>,
  minLength = 8
): string[] {
  const hits: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    if (value.length < minLength) continue;
    if (text.includes(value)) {
      hits.push(name);
      continue;
    }
    // JSONL sessions store `"` and `\` escaped; a value printed into a JSON
    // string will not match its raw form.
    const escaped = JSON.stringify(value).slice(1, -1);
    if (escaped !== value && text.includes(escaped)) hits.push(name);
  }
  return hits;
}

/** Only the added lines of a `git diff --unified=0` patch. Removed lines are
 *  cleanup, not a new leak — scanning them fails a PR that deletes an
 *  already-committed secret. */
export function addedLines(patch: string): string {
  const out: string[] = [];
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    // inside a hunk every '+' is an added line, including content that itself
    // starts with "++"; the file header's "+++ b/..." is before the first "@@"
    if (inHunk && line.startsWith("+")) out.push(line.slice(1));
  }
  return out.join("\n");
}

export function findSecretValuesInAddedLines(
  patch: string,
  values: Record<string, string>,
  minLength = 8
): string[] {
  return findSecretValues(addedLines(patch), values, minLength);
}

/** Scan the issue's stage sessions for leaked values. Reads the newest files
 *  first, capped per file (a session can be large); a hit is a receipt, never
 *  a lap failure — only the committed diff gate blocks. */
export function scanSessionDirForSecrets(
  dir: string,
  values: Record<string, string>,
  opts: { maxBytesPerFile?: number; sinceMs?: number } = {}
): string[] {
  const wanted = Object.values(values).filter((v) => v.length >= 8);
  if (wanted.length === 0 || !existsSync(dir)) return [];
  const cap = opts.maxBytesPerFile ?? 20_000_000;
  const files: { path: string; mtime: number }[] = [];
  try {
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".jsonl")) continue;
      const path = join(dir, f);
      try {
        const mtime = statSync(path).mtimeMs;
        if (opts.sinceMs !== undefined && mtime < opts.sinceMs) continue;
        files.push({ path, mtime });
      } catch {
        // raced away
      }
    }
  } catch {
    return [];
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const hits = new Set<string>();
  for (const file of files) {
    let text = "";
    try {
      const size = statSync(file.path).size;
      if (size <= cap) {
        text = readFileSync(file.path, "utf8");
      } else {
        // head + tail: a leak printed late in a long session must not be
        // missed just because the file exceeds the read cap
        const half = Math.max(1, Math.floor(cap / 2));
        const fd = openSync(file.path, "r");
        try {
          const headBuf = Buffer.alloc(half);
          const headRead = readSync(fd, headBuf, 0, half, 0);
          const tailPos = Math.max(0, size - half);
          const tailBuf = Buffer.alloc(half);
          const tailRead = readSync(fd, tailBuf, 0, half, tailPos);
          text = `${headBuf.subarray(0, headRead).toString("utf8")}\n${tailBuf.subarray(0, tailRead).toString("utf8")}`;
        } finally {
          closeSync(fd);
        }
      }
    } catch {
      continue;
    }
    for (const name of findSecretValues(text, values)) hits.add(name);
    if (hits.size === wanted.length) break;
  }
  return [...hits];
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

export interface SecretsPatch {
  /** names to set/replace; values are write-only */
  set?: Record<string, string>;
  /** names to remove from the file */
  delete?: string[];
}

/**
 * Partial update for the control-plane form: set/replace and/or delete names
 * while preserving comments, ordering and untouched lines. Strict like the
 * full-file write path (a half-applied patch would silently drop a credential)
 * and atomic via writeRepoSecrets. Returns NAMES only.
 */
export function patchRepoSecrets(
  stateDir: string,
  slug: string,
  patch: SecretsPatch
): { path: string; names: string[]; changed: string[]; deleted: string[] } {
  if (!patch || typeof patch !== "object" || Array.isArray(patch))
    throw new Error("secrets patch must be an object {set?: {NAME: value}, delete?: [NAME]}");
  const set = patch.set ?? {};
  const del = patch.delete ?? [];
  if (!set || typeof set !== "object" || Array.isArray(set))
    throw new Error("secrets patch set must be an object of NAME → value strings");
  if (!Array.isArray(del) || del.some((n) => typeof n !== "string"))
    throw new Error("secrets patch delete must be an array of names");
  const validateName = (name: string) => {
    if (!SECRET_NAME_RE.test(name)) throw new Error(`"${name}" is not an environment-variable name`);
    const reserved = reservedSecretReason(name);
    if (reserved === "factory-secret")
      throw new Error(`"${name}" is delivered by the factory itself and cannot be a repo secret`);
    if (reserved === "runtime-plumbing")
      throw new Error(`"${name}" is stage runtime plumbing the factory controls — pick another name`);
  };
  const setNames = Object.keys(set);
  for (const name of setNames) {
    validateName(name);
    const value = set[name];
    if (typeof value !== "string") throw new Error(`value for "${name}" must be a string`);
    if (/[\r\n]/.test(value)) throw new Error(`value for "${name}" must be one line (env-file values cannot contain newlines)`);
    if (/^\s|\s$/.test(value))
      throw new Error(`value for "${name}" has leading/trailing whitespace — the env-file reader trims it; remove the spaces`);
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))))
      throw new Error(`value for "${name}" starts and ends with quotes — the env-file reader would strip them; store the value without outer quotes`);
  }
  const deleteSet = new Set<string>();
  for (const name of del) {
    validateName(name);
    if (set[name] !== undefined) throw new Error(`"${name}" cannot be both set and deleted in one patch`);
    deleteSet.add(name);
  }
  if (setNames.length === 0 && deleteSet.size === 0) throw new Error("secrets patch changes nothing");
  if (!existsSync(join(stateDir, "repos", slug, "config.json"))) throw new Error(`repo ${slug} is not onboarded`);
  const path = secretsPath(stateDir, slug);
  const content = existsSync(path) ? readFileSync(path, "utf8") : "";
  const lines = content.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const seen = new Map<string, number>();
  lines.forEach((raw, i) => {
    let parsed: { name: string; value: string } | null;
    try {
      parsed = parseLine(raw);
    } catch (e: any) {
      throw new Error(`existing secrets.env line ${i + 1}: ${e.message}`);
    }
    if (!parsed) return;
    if (seen.has(parsed.name)) throw new Error(`existing secrets.env has duplicate name "${parsed.name}" — fix the file first`);
    seen.set(parsed.name, i);
  });
  const changed: string[] = [];
  for (const [name, value] of Object.entries(set)) {
    const line = `${name}=${value}`;
    const idx = seen.get(name);
    if (idx === undefined) {
      lines.push(line);
      changed.push(name);
    } else if (lines[idx] !== line) {
      lines[idx] = line;
      changed.push(name);
    }
  }
  const kept = deleteSet.size
    ? lines.filter((raw) => {
        try {
          const parsed = parseLine(raw);
          return !parsed || !deleteSet.has(parsed.name);
        } catch {
          return true; // validated above; a comment/blank line has no name
        }
      })
    : lines;
  const written = writeRepoSecrets(stateDir, slug, kept.join("\n") + (kept.length ? "\n" : ""));
  return {
    path: written.path,
    names: written.names,
    changed: [...new Set(changed)],
    deleted: [...deleteSet].filter((name) => seen.has(name)),
  };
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
