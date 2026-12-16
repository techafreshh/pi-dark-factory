/**
 * Factory model administration — the write side of ~/.pi/agent/models.json.
 *
 * The roster is the routing table every pi stage reads: providers, their
 * baseUrl/api/key, and the models each accepts. Until now it was a hand-edited
 * server-side file; this module makes it a guarded operation shared by the
 * daemon (factoryd), the CLI and the dashboard:
 *
 *   - a provider patch is validated before anything touches disk;
 *   - every model is SMOKED (one tiny --no-tools call) before the active file
 *     is swapped, so a bad key/baseUrl/model id can never break every lap;
 *   - the live file is backed up and replaced atomically (tmp + rename, 600);
 *   - values never leave through a read path (opsModels returns set/source
 *     only — the dashboard can render the roster without seeing a key);
 *   - deleting a provider is refused while a repo config still references it.
 *
 * The candidate smoke runs in a throwaway HOME with only models.json and the
 * real auth store copied in, so the active roster is never briefly invalid and
 * the factory's extensions/skills never load into a smoke call.
 */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseModelString } from "./config";
import { agentEnv } from "./agentenv";
import { MODEL_DIALECTS, resolveModelDialect, modelDialectPath, supportedDialectPaths } from "./model-dialects";
import { acquireModelLock, releaseModelLock } from "./lock";
import { parseEventStream } from "./pievents";
import { receipt } from "./receipts";
import { SECRET_NAME_RE, reservedSecretReason } from "./secrets";
import { sh } from "./sh";
import type { ModelSpec, Usage } from "./types";

/** models.json lives in the factory user's pi home. PDF_MODELS_JSON is an
 *  explicit override for tests and unusual installs; production uses HOME. */
export function modelsJsonPath(): string {
  return process.env.PDF_MODELS_JSON || join(process.env.HOME ?? homedir(), ".pi", "agent", "models.json");
}

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
/** pi 1.3.0's models.json accepts only these input modalities; any other value
 *  makes pi reject the whole file, which a smoke reports as Unknown provider. */
const PI_INPUT_MODALITIES = ["text", "image"] as const;
function piInputModalities(input: unknown): string[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const out = input.filter(
    (v): v is string => typeof v === "string" && (PI_INPUT_MODALITIES as readonly string[]).includes(v)
  );
  return [...new Set(out)];
}
const PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Provider-key env names the dashboard may store as "$NAME". Restricting
 *  this is a security boundary: a scoped dashboard key must not be able to
 *  point a provider's bearer token at an arbitrary daemon variable. Operators
 *  extend it with PDF_MODEL_KEY_ENVS (comma-separated) in factoryd.env. */
export const DEFAULT_MODEL_KEY_ENVS = [
  "ANTHROPIC_API_KEY",
  "OPENROUTER_API_KEY",
  "ZAI_API_KEY",
  "DEEPSEEK_API_KEY",
] as const;
export function allowedModelKeyEnvs(): Set<string> {
  const extra = (process.env.PDF_MODEL_KEY_ENVS ?? "")
    .split(",")
    .map((s) => s.trim())
    // never let the allowlist itself name a factory-delivered or plumbing var
    .filter((n) => SECRET_NAME_RE.test(n) && reservedSecretReason(n) === null);
  return new Set([...DEFAULT_MODEL_KEY_ENVS, ...extra]);
}

/** Provider ids present in pi's auth.json credential store (names only — the
 *  values are never read into a response). pi consults this before
 *  models.json, so a new provider id that collides with an entry could send
 *  the stored credential to a freshly supplied baseUrl.
 *
 *  pi's shape is `Record<providerId, {type: "api_key"|"oauth", ...}>`; an
 *  unexpected top-level shape fails closed rather than skipping the check. */
function readAuthProviderIds(modelsPath: string): Set<string> {
  const file = join(dirname(modelsPath), "auth.json");
  if (!existsSync(file)) return new Set();
  let raw: any;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e: any) {
    throw new ModelAdminError(
      `cannot read ${file} to check for provider-id collisions (${e.message}) — fix it or use the operator key`,
      422
    );
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new ModelAdminError(
      `${file} is not a provider→credential object — fix it or use the operator key`,
      422
    );
  const ids = new Set<string>();
  // a provider entry is an object; scalar top-level keys are metadata
  for (const [k, v] of Object.entries(raw)) if (v && typeof v === "object" && !Array.isArray(v)) ids.add(k.toLowerCase());
  return ids;
}

/** Optional host allowlist for providers created with the scoped dashboard
 *  key: comma-separated hostnames; a leading "." matches a subdomain suffix.
 *  Unset = any HTTPS host (the accepted-risk default in docs/design-decisions.md). */
export function allowedModelHosts(): string[] {
  return (process.env.PDF_MODEL_HOSTS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function hostMatches(host: string, allow: string[]): boolean {
  return allow.some((h) => (h.startsWith(".") ? host === h.slice(1) || host.endsWith(h) : host === h));
}

/** Provider ids pi reports as available right now (`pi --list-models`): the
 *  configured roster plus built-in providers backed by auth.json or an
 *  environment key. An id that is NEW to models.json but appears here has a
 *  credential source pi would prefer. Best-effort: a missing pi/binary or a
 *  failed call leaves the auth.json guard in place. */
let probeWarned = false;

async function piAvailableProviderIds(): Promise<Set<string>> {
  const res = await sh([process.env.PDF_PI_BINARY ?? "pi", "--list-models"], { timeoutMs: 10_000 });
  if (res.code !== 0 || res.timedOut) {
    // one line per process: an operator should know the dynamic guard is off
    if (!probeWarned) {
      probeWarned = true;
      console.error(
        `[models] pi --list-models probe failed (${res.timedOut ? "timeout" : `exit ${res.code}`}) — falling back to the auth.json guard`
      );
    }
    return new Set();
  }
  const lines = res.stdout.split(/\r?\n/);
  const header = lines.findIndex((l) => /^\s*provider\s+model\b/.test(l));
  if (header < 0) return new Set();
  const ids = new Set<string>();
  for (const line of lines.slice(header + 1)) {
    const first = line.trim().split(/\s+/)[0] ?? "";
    if (PROVIDER_ID_RE.test(first)) ids.add(first.toLowerCase());
  }
  return ids;
}

/** A rejected model-admin operation. factoryd maps `status` straight onto
 *  the HTTP answer (422 for validation/smoke, 404 for an unknown provider,
 *  409 for a concurrent edit) and passes `detail` through for the UI. */
export class ModelAdminError extends Error {
  constructor(
    message: string,
    public status = 422,
    public detail?: unknown
  ) {
    super(message);
  }
}

export interface ModelFileEntry {
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: string[];
  contextWindow?: number;
  maxTokens?: number;
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; [k: string]: unknown };
  thinkingLevelMap?: Record<string, string | null>;
  [k: string]: unknown;
}

export interface ProviderFileEntry {
  name?: string;
  baseUrl: string;
  api: string;
  apiKey?: string;
  models: ModelFileEntry[];
  [k: string]: unknown;
}

export interface PublicModel {
  id: string;
  name?: string;
  reasoning: boolean;
  input?: string[];
  contextWindow?: number;
  maxTokens?: number;
  cost?: ModelFileEntry["cost"];
  /** Pi compatibility flags (e.g. supportsDeveloperRole), preserved verbatim
   *  through dashboard edits so provider quirks never need code branches */
  compat?: Record<string, unknown>;
  thinking?: { supported: string[]; unsupported: string[] };
  /** the raw map, so an edit can preserve a custom mapping the 3-preset UI
   *  form cannot express (e.g. { high: "xhigh" }) */
  thinkingLevelMap?: Record<string, string | null>;
}

export interface PublicProvider {
  name: string;
  displayName?: string;
  api: string;
  baseUrl: string;
  /** true when an apiKey (inline or "$ENV") is configured — never the value */
  keySet: boolean;
  keySource: "inline" | "env" | "missing";
  /** the env var NAME when apiKey is "$NAME" — never its value */
  keyEnv?: string;
  models: PublicModel[];
}

export interface ModelSmokeResult {
  ok: boolean;
  provider: string;
  model: string;
  thinking?: string;
  latency_ms: number;
  output?: string;
  usage?: Usage | null;
  error?: string;
}

export interface ModelSmokeRequest {
  spec: ModelSpec;
  /** the full models.json the smoke must route through (candidate or live) */
  modelsPath: string;
  /** directory holding auth.json/models-store.json (usually the live agent
   *  dir); defaults to dirname(modelsPath) */
  authDir?: string;
  timeoutMs: number;
}

export type ModelSmokeRunner = (req: ModelSmokeRequest) => Promise<ModelSmokeResult>;

export interface ModelAdminOpts {
  /** false = write without a live call (explicit, receipted, warned) */
  smoke?: boolean;
  /** test/seam override for the smoke runner */
  runSmoke?: ModelSmokeRunner;
  smokeTimeoutMs?: number;
  /** false = scoped dashboard key: creating a NEW provider-key→host binding
   *  requires the operator key (the dashboard may only reuse an existing one) */
  operator?: boolean;
}

function redactedKeyFlags(apiKey: unknown): Pick<PublicProvider, "keySet" | "keySource" | "keyEnv"> {
  if (typeof apiKey !== "string" || apiKey === "") return { keySet: false, keySource: "missing" };
  if (apiKey.startsWith("$") && apiKey.length > 1)
    return { keySet: true, keySource: "env", keyEnv: apiKey.slice(1) };
  return { keySet: true, keySource: "inline" };
}

export function publicProvider(id: string, p: any): PublicProvider {
  const models: PublicModel[] = (Array.isArray(p.models) ? p.models : []).map((m: any) => {
    const map = m.thinkingLevelMap as Record<string, unknown> | undefined;
    return {
      id: m.id,
      ...(typeof m.name === "string" ? { name: m.name } : {}),
      reasoning: m.reasoning === true,
      ...(Array.isArray(m.input) ? { input: m.input } : {}),
      ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
      ...(m.maxTokens !== undefined ? { maxTokens: m.maxTokens } : {}),
      ...(m.cost && typeof m.cost === "object" ? { cost: m.cost } : {}),
      ...(m.compat && typeof m.compat === "object" && !Array.isArray(m.compat) ? { compat: m.compat } : {}),
      ...(map
        ? {
            thinking: {
              supported: Object.entries(map).filter(([, v]) => v !== null).map(([k]) => k),
              unsupported: Object.entries(map).filter(([, v]) => v === null).map(([k]) => k),
            },
            // raw map for round-tripping an edit; the UI presets are lossy
            ...(Object.values(map).every((v) => v === null || typeof v === "string")
              ? { thinkingLevelMap: { ...(map as Record<string, string | null>) } }
              : {}),
          }
        : {}),
    };
  });
  return {
    name: id,
    ...(typeof p.name === "string" && p.name !== id ? { displayName: p.name } : {}),
    // users see endpoint paths (/chat/completions, /responses, /messages);
    // models.json keeps Pi's dialect token, translated at this boundary
    api: modelDialectPath(p.api),
    baseUrl: p.baseUrl,
    ...redactedKeyFlags(p.apiKey),
    models,
  };
}

/** The read verb: live provider roster, keys stripped. */
export function modelsOverview(): { providers: PublicProvider[]; note?: string } {
  const path = modelsJsonPath();
  if (!existsSync(path)) return { providers: [], note: `no ${path} — no providers provisioned on this factory` };
  const raw = JSON.parse(readFileSync(path, "utf8"));
  return { providers: Object.entries(raw.providers ?? {}).map(([id, p]) => publicProvider(id, p)) };
}

function readModelsFile(): { path: string; raw: any } {
  const path = modelsJsonPath();
  if (!existsSync(path)) return { path, raw: { providers: {} } };
  let raw: any;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e: any) {
    throw new ModelAdminError(`models.json is not valid JSON (${path}) — fix it before using the model admin: ${e.message}`, 422);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new ModelAdminError(`models.json must be a JSON object with a "providers" map (${path})`, 422);
  if (!raw.providers || typeof raw.providers !== "object" || Array.isArray(raw.providers)) raw.providers = {};
  return { path, raw };
}

function writeModelsAtomic(path: string, raw: any) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmp, JSON.stringify(raw, null, 2) + "\n", { mode: 0o600 });
    chmodSync(tmp, 0o600); // writeFileSync's mode is masked by umask
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Timestamped backups, pruned to the newest 10. The manual *.bak and
 *  *.pre-* files an operator made are never touched. */
function backupModels(path: string): string | null {
  if (!existsSync(path)) return null;
  const backup = `${path}.bak-${new Date().toISOString().replace(/[-:.]/g, "")}`;
  copyFileSync(path, backup);
  chmodSync(backup, 0o600);
  try {
    const dir = dirname(path);
    const prefix = `${path.split("/").pop()}.bak-`;
    const old = readdirSync(dir)
      .filter((f) => f.startsWith(prefix))
      .sort()
      .reverse();
    for (const f of old.slice(10)) rmSync(join(dir, f), { force: true });
  } catch {
    // pruning is housekeeping; never fail the write for it
  }
  return backup;
}

function isPrivateHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h === "host.docker.internal" || h === "::1") return true;
  if (/^127\./.test(h)) return true;
  if (/^10\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  return /^172\.(1[6-9]|2\d|3[01])\./.test(h);
}

function validateBaseUrl(raw: string) {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ModelAdminError(`baseUrl must be a valid URL (got ${JSON.stringify(raw)})`, 422);
  }
  if (u.username || u.password)
    throw new ModelAdminError("baseUrl must not carry credentials — put the key in apiKey/apiKeyEnv", 422);
  if (u.protocol === "https:") return;
  if (u.protocol === "http:" && isPrivateHost(u.hostname)) return;
  throw new ModelAdminError(
    `baseUrl must be https (http is allowed only for loopback, private LAN hosts or the key router's host.docker.internal) — got ${u.protocol}//${u.hostname}`,
    422
  );
}

function validateModel(raw: any, i: number, dialectPath?: string): ModelFileEntry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new ModelAdminError(`models[${i}] must be an object`, 422);
  if (typeof raw.id !== "string" || !raw.id.trim())
    throw new ModelAdminError(`models[${i}].id must be a non-empty string`, 422);
  const id = raw.id.trim();
  if (/[\s:]/.test(id))
    throw new ModelAdminError(
      `models[${i}].id "${id}" must not contain whitespace or ":" — the config's provider/model:thinking form reserves the colon`,
      422
    );
  if (raw.name !== undefined && (typeof raw.name !== "string" || !raw.name.trim()))
    throw new ModelAdminError(`models[${i}].name must be a non-empty string`, 422);
  if (raw.reasoning !== undefined && typeof raw.reasoning !== "boolean")
    throw new ModelAdminError(`models[${i}].reasoning must be true or false`, 422);
  let input: string[] | undefined;
  if (raw.input !== undefined) {
    if (!Array.isArray(raw.input) || raw.input.some((v: unknown) => typeof v !== "string"))
      throw new ModelAdminError(`models[${i}].input must be an array of strings (e.g. ["text","image"])`, 422);
    // pi rejects the entire roster on a modality it does not know; keep only
    // the ones it supports instead of writing a file the next smoke cannot load
    input = piInputModalities(raw.input) ?? [];
  }
  for (const k of ["contextWindow", "maxTokens"] as const) {
    if (raw[k] !== undefined && (!Number.isInteger(raw[k]) || raw[k] <= 0))
      throw new ModelAdminError(`models[${i}].${k} must be a whole number above 0`, 422);
  }
  let cost: Record<string, number> | undefined;
  if (raw.cost !== undefined) {
    if (!raw.cost || typeof raw.cost !== "object" || Array.isArray(raw.cost))
      throw new ModelAdminError(`models[${i}].cost must be an object {input, output, cacheRead, cacheWrite}`, 422);
    // pi 1.3.0 rejects a models.json whose cost object omits any of the four
    // keys, and a rejected file makes every provider unknown to a smoke. Fill
    // the missing keys with 0 instead of writing a roster pi cannot load.
    cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) {
      const v = raw.cost[k];
      if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v) || v < 0))
        throw new ModelAdminError(`models[${i}].cost.${k} must be a non-negative number`, 422);
      if (typeof v === "number") cost[k] = v;
    }
  }
  if (raw.thinkingLevelMap !== undefined) {
    if (!raw.thinkingLevelMap || typeof raw.thinkingLevelMap !== "object" || Array.isArray(raw.thinkingLevelMap))
      throw new ModelAdminError(
        `models[${i}].thinkingLevelMap must be an object of ${THINKING_LEVELS.join("|")} → string|null`,
        422
      );
    for (const [level, mapped] of Object.entries(raw.thinkingLevelMap)) {
      if (!(THINKING_LEVELS as readonly string[]).includes(level))
        throw new ModelAdminError(
          `models[${i}].thinkingLevelMap.${level} is not a thinking level (${THINKING_LEVELS.join(", ")})`,
          422
        );
      if (mapped !== null && (typeof mapped !== "string" || !mapped))
        throw new ModelAdminError(`models[${i}].thinkingLevelMap.${level} must be a string or null`, 422);
    }
  }
  let compat: Record<string, unknown> | undefined;
  if (raw.compat !== undefined) {
    if (!raw.compat || typeof raw.compat !== "object" || Array.isArray(raw.compat))
      throw new ModelAdminError(`models[${i}].compat must be an object of compatibility flags`, 422);
    compat = { ...raw.compat };
  }
  // Chat Completions endpoints universally accept the standard `system` role;
  // Pi sends the newer OpenAI `developer` role by default, which many
  // "OpenAI-compatible" providers reject in smoke/tool calls. Default to the
  // compatible role unless the provider config says otherwise.
  if (dialectPath === "/chat/completions") compat = { supportsDeveloperRole: false, ...(compat ?? {}) };
  return {
    ...raw,
    id,
    ...(input !== undefined ? { input } : {}),
    ...(cost ? { cost } : {}),
    ...(compat ? { compat } : {}),
  };
}

function validateProviderPatch(
  id: string,
  patch: any,
  existing: any,
  context: { providers: Record<string, any>; operator: boolean }
): { provider: ProviderFileEntry; warnings: string[] } {
  const warnings: string[] = [];
  const baseUrl = patch.baseUrl !== undefined ? patch.baseUrl : existing?.baseUrl;
  if (typeof baseUrl !== "string" || !baseUrl) throw new ModelAdminError("provider baseUrl is required", 422);
  validateBaseUrl(baseUrl);
  const apiInput = patch.api !== undefined ? patch.api : existing?.api !== undefined ? existing.api : "/chat/completions";
  const dialect = resolveModelDialect(apiInput);
  if (!dialect)
    throw new ModelAdminError(
      `provider api must be an endpoint path such as ${MODEL_DIALECTS.map((d) => `"${d.path}"`).join(", ")} (got ${JSON.stringify(apiInput)})`,
      422
    );
  // models.json is read by Pi, which needs its dialect token; the factory-facing
  // representation (API, dashboard, CLI) is the endpoint path
  const api = dialect.piApi;
  const name = patch.name !== undefined ? patch.name : existing?.name ?? id;
  if (typeof name !== "string" || !name.trim())
    throw new ModelAdminError("provider name must be a non-empty string", 422);
  if (patch.apiKey !== undefined && typeof patch.apiKey !== "string")
    throw new ModelAdminError("apiKey must be a string (write-only; omit to keep the existing key)", 422);
  if (patch.apiKeyEnv !== undefined && (typeof patch.apiKeyEnv !== "string" || !SECRET_NAME_RE.test(patch.apiKeyEnv)))
    throw new ModelAdminError(`apiKeyEnv must be an environment-variable name (got ${JSON.stringify(patch.apiKeyEnv)})`, 422);
  const keyInput = typeof patch.apiKey === "string" ? patch.apiKey : "";
  const envInput = typeof patch.apiKeyEnv === "string" ? patch.apiKeyEnv : "";
  if (keyInput && envInput) throw new ModelAdminError("provide apiKey OR apiKeyEnv, not both", 422);
  if (envInput) {
    const reserved = reservedSecretReason(envInput);
    if (reserved === "factory-secret")
      throw new ModelAdminError(
        `apiKeyEnv "${envInput}" is a factory-delivered credential and cannot be a provider key (allowed: ${[...allowedModelKeyEnvs()].join(", ")})`,
        422
      );
    if (reserved === "runtime-plumbing")
      throw new ModelAdminError(`apiKeyEnv "${envInput}" is stage runtime plumbing and cannot be a provider key`, 422);
    if (!allowedModelKeyEnvs().has(envInput))
      throw new ModelAdminError(
        `apiKeyEnv "${envInput}" is not an allowed provider-key name (allowed: ${[...allowedModelKeyEnvs()].join(", ")}; extend with PDF_MODEL_KEY_ENVS in factoryd.env)`,
        422
      );
    if (!context.operator) {
      // bind an env key to the host(s) already using it: a scoped key must not
      // be able to point ANTHROPIC_API_KEY at an attacker's baseUrl
      const boundHosts = new Set<string>();
      for (const p of Object.values(context.providers ?? {})) {
        if (!p || p.apiKey !== `$${envInput}`) continue;
        try {
          boundHosts.add(new URL(p.baseUrl).host);
        } catch {
          // a malformed existing URL cannot be a binding
        }
      }
      if (boundHosts.size === 0)
        throw new ModelAdminError(
          `apiKeyEnv "${envInput}" has no existing provider host binding — creating the first binding requires the operator key`,
          422
        );
      const host = new URL(baseUrl).host;
      if (!boundHosts.has(host))
        throw new ModelAdminError(
          `apiKeyEnv "${envInput}" is bound to ${[...boundHosts].join(", ")} — a scoped key cannot point it at ${host}`,
          422
        );
    }
  }
  // A baseUrl change must never carry the old key to a new host. OAuth-only
  // providers are therefore pinned until an explicit key is supplied.
  const baseUrlChanged = !!existing && typeof existing.baseUrl === "string" && existing.baseUrl !== baseUrl;
  if (!context.operator && existing && baseUrlChanged)
    throw new ModelAdminError(
      "changing an existing provider's baseUrl requires the operator key — a stored auth.json credential could follow it to the new host",
      422
    );
  if (baseUrlChanged && !keyInput && !envInput)
    throw new ModelAdminError(
      "changing baseUrl requires re-entering apiKey or apiKeyEnv — the existing key is never sent to a new host",
      422
    );
  if (!context.operator) {
    // pi resolves an inline apiKey as a value: a leading "!" runs it as a
    // shell command and "$VAR"/"${VAR}" interpolate the environment. A scoped
    // key may only write a literal inline value; env references go through
    // apiKeyEnv (allowlisted + host-bound).
    if (keyInput && (keyInput.startsWith("!") || keyInput.includes("$")))
      throw new ModelAdminError(
        "inline apiKey for the scoped key must be a literal — !commands and $interpolation are operator-only; use apiKeyEnv for environment keys",
        422
      );
    const preserved = !keyInput && !envInput ? existing?.apiKey : undefined;
    if (typeof preserved === "string") {
      if (preserved.startsWith("!"))
        throw new ModelAdminError(
          "this provider's stored inline apiKey uses a !command — editing it requires the operator key",
          422
        );
      const ref = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(preserved);
      if (ref) {
        if (!allowedModelKeyEnvs().has(ref[1]))
          throw new ModelAdminError(
            `this provider's stored key references $${ref[1]}, which is not an allowed provider-key name — editing it requires the operator key`,
            422
          );
      } else if (preserved.includes("$")) {
        throw new ModelAdminError(
          "this provider's stored inline apiKey uses $interpolation — editing it requires the operator key",
          422
        );
      }
    }
  }
  let apiKey = existing?.apiKey;
  if (envInput) apiKey = `$${envInput}`;
  else if (keyInput) apiKey = keyInput;
  else if (!existing && !apiKey)
    warnings.push("no apiKey/apiKeyEnv set — the smoke call will tell you whether pi has another auth source (auth.json/OAuth or a keyless endpoint)");
  if (envInput)
    warnings.push(
      `apiKeyEnv "${envInput}" stores "$${envInput}" — set it in factoryd.env and in each repo's env.pass_env, then restart pi-factoryd (tick children inherit the daemon's environment)`
    );

  const modelsInput = patch.models !== undefined ? patch.models : existing?.models;
  if (!Array.isArray(modelsInput) || modelsInput.length === 0)
    throw new ModelAdminError("provider models must be a non-empty array", 422);
  // accept bare model-id strings as the basic form; objects carry tuning fields
  const models = modelsInput.map((m: any, i: number) =>
    validateModel(typeof m === "string" ? { id: m } : m, i, dialect.path)
  );
  const seen = new Set<string>();
  for (const m of models) {
    if (seen.has(m.id)) throw new ModelAdminError(`duplicate model id "${m.id}" — ids must be unique within a provider`, 422);
    seen.add(m.id);
  }

  const provider: ProviderFileEntry = { name, baseUrl, api, models };
  // Preserve unknown provider fields an operator added by hand (e.g. pi's
  // future knobs); known fields always come from the validated patch.
  if (existing) for (const [k, v] of Object.entries(existing)) if (!(k in provider) && k !== "apiKey") (provider as any)[k] = v;
  if (apiKey) provider.apiKey = apiKey;
  return { provider, warnings };
}

function preferredThinking(m: ModelFileEntry): string | undefined {
  const map = m.thinkingLevelMap;
  if (!map) return undefined;
  for (const level of ["medium", "low", "high", "minimal", "xhigh", "max", "off"]) {
    if (map[level] !== null && map[level] !== undefined) return level;
  }
  return undefined;
}

function providerKeyRef(modelsPath: string, provider: string): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(modelsPath, "utf8"));
    const key = raw?.providers?.[provider]?.apiKey;
    if (typeof key !== "string") return undefined;
    // only an exact, allowlisted env reference may pass a variable into the
    // smoke child; inline values stay in models.json
    const ref = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(key);
    if (ref) return allowedModelKeyEnvs().has(ref[1]) ? key : undefined;
    return key;
  } catch {
    return undefined;
  }
}

/** One tiny live call through the candidate roster. Never throws: a failed
 *  smoke returns ok:false so the caller can report all failures together. */
export async function runModelSmoke(req: ModelSmokeRequest): Promise<ModelSmokeResult> {
  const started = Date.now();
  const base = {
    provider: req.spec.provider,
    model: req.spec.model,
    ...(req.spec.thinking ? { thinking: req.spec.thinking } : {}),
  };
  // preflight: pi's "Unknown provider" is otherwise indistinguishable from a
  // candidate that never contained the provider at all. The candidate is
  // written by this process, so check it before spending a subprocess.
  try {
    const roster = JSON.parse(readFileSync(req.modelsPath, "utf8"));
    const providers = roster?.providers && typeof roster.providers === "object" ? roster.providers : {};
    const provider = Object.hasOwn(providers, req.spec.provider) ? providers[req.spec.provider] : undefined;
    if (!provider)
      return {
        ok: false,
        ...base,
        latency_ms: 0,
        error: `candidate roster has no provider "${req.spec.provider}" (has: ${Object.keys(providers).slice(0, 12).join(", ") || "none"})`,
      };
    const model = Array.isArray(provider.models) ? provider.models.find((m: any) => m?.id === req.spec.model) : undefined;
    if (!model)
      return {
        ok: false,
        ...base,
        latency_ms: 0,
        error: `provider "${req.spec.provider}" has no model "${req.spec.model}" (has: ${(provider.models ?? [])
          .map((m: any) => m?.id)
          .filter(Boolean)
          .slice(0, 12)
          .join(", ")})`,
      };
  } catch (e: any) {
    return {
      ok: false,
      ...base,
      latency_ms: 0,
      error: `candidate roster is unreadable: ${String(e?.message ?? e).slice(0, 200)}`,
    };
  }
  const tempHome = mkdtempSync(join(tmpdir(), "pdf-model-smoke-"));
  try {
    const agentDir = join(tempHome, ".pi", "agent");
    mkdirSync(agentDir, { recursive: true });
    copyFileSync(req.modelsPath, join(agentDir, "models.json"));
    chmodSync(join(agentDir, "models.json"), 0o600);
    // the real auth store (OAuth/API-key logins) rides along; extensions and
    // skills deliberately do not — a smoke tests the provider, not the agent
    const authDir = req.authDir ?? dirname(req.modelsPath);
    for (const f of ["auth.json", "models-store.json"]) {
      const src = join(authDir, f);
      if (!existsSync(src)) continue;
      copyFileSync(src, join(agentDir, f));
      chmodSync(join(agentDir, f), 0o600);
    }
    const binary = process.env.PDF_PI_BINARY ?? "pi";
    const args = [binary, "--mode", "json", "--no-tools", "--provider", req.spec.provider, "--model", req.spec.model];
    if (req.spec.thinking) args.push("--thinking", req.spec.thinking);
    // The smoke child gets the agentEnv allowlist plus the ONE provider-key
    // variable the candidate roster names — never the daemon's full env (a
    // scoped dashboard key must not be able to send FACTORY_API_KEY or
    // GH_TOKEN to a provider baseUrl).
    const providerKey = providerKeyRef(req.modelsPath, req.spec.provider);
    const pass = typeof providerKey === "string" && providerKey.startsWith("$") && providerKey.length > 1 ? [providerKey.slice(1)] : [];
    const smokeEnv = { ...agentEnv(pass, process.env, { always: false }), HOME: tempHome };
    const res = await sh(args, {
      timeoutMs: req.timeoutMs,
      env: smokeEnv,
      inheritEnv: false,
      killGroup: true,
      input: "say OK",
    });
    const parsed = parseEventStream(res.stdout.split("\n"));
    const ok = !res.timedOut && res.code === 0 && parsed.assistantText !== null;
    const redact = (s: string) => redactKnownSecrets(s, req.modelsPath);
    let error: string | undefined;
    if (!ok) {
      const stderr = res.stderr.trim();
      // pi logs a "Warning: errors loading models.json" line and then falls
      // back to built-ins; without it the CLI's "Unknown provider" is
      // misleading. Surface the warning next to the error.
      const warning = stderr
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => /models\.json/i.test(l));
      let detail = res.timedOut
        ? `timed out after ${Math.round(req.timeoutMs / 1000)}s`
        : res.code !== 0
          ? `pi exited ${res.code}: ${(parsed.errorHint ?? stderr.split("\n").slice(-5).join("\n")).slice(0, 500)}`
          : `no assistant message (${parsed.errorHint ?? stderr.slice(0, 300)})`;
      if (warning && !detail.includes(warning)) detail += ` — ${warning}`;
      if (/Unknown provider/i.test(detail)) {
        // the candidate is written by us, so its provider list is the first
        // thing to check when pi claims not to know the requested provider
        try {
          const roster = JSON.parse(readFileSync(req.modelsPath, "utf8"));
          const providers = Object.keys(roster?.providers ?? {}).slice(0, 12);
          detail += ` (candidate providers: ${providers.join(", ") || "none"})`;
        } catch {}
        // `--mode json` suppresses the registry's models.json warning, so ask
        // the registry directly. A schema error here names the exact field
        // instead of leaving a bare "Unknown provider".
        try {
          const diag = await sh([binary, "--list-models"], {
            timeoutMs: 10_000,
            env: smokeEnv,
            inheritEnv: false,
            killGroup: true,
          });
          const schema = `${diag.stdout}\n${diag.stderr}`
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => /^-\s/.test(l) || /Invalid models\.json|errors loading models\.json/i.test(l))
            .slice(0, 6)
            .join(" | ");
          if (schema && !detail.includes(schema)) detail += ` — ${schema}`;
        } catch {}
      }
      error = redact(detail.slice(0, 900));
    }
    return {
      ok,
      ...base,
      latency_ms: Date.now() - started,
      ...(parsed.assistantText ? { output: redact(parsed.assistantText).slice(0, 200) } : {}),
      usage: parsed.usage ?? null,
      ...(error ? { error } : {}),
    };
  } catch (e: any) {
    return { ok: false, ...base, latency_ms: Date.now() - started, error: `smoke failed: ${String(e?.message ?? e).slice(0, 500)}` };
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }
}

/** Replace literal keys and resolved $ENV values from the roster in any text
 *  a smoke error might echo back. Values never reach a receipt or a response. */
function redactKnownSecrets(text: string, modelsPath: string): string {
  let out = text;
  try {
    const raw = JSON.parse(readFileSync(modelsPath, "utf8"));
    for (const p of Object.values<any>(raw.providers ?? {})) {
      const key = p?.apiKey;
      if (typeof key !== "string" || key.length < 4) continue;
      const value = key.startsWith("$") ? process.env[key.slice(1)] : key;
      if (value) out = out.split(value).join("[redacted]");
    }
  } catch {
    // a malformed candidate never reaches this path (validation wrote it)
  }
  return out;
}

function smokeTimeout(opts: ModelAdminOpts): number {
  const n = opts.smokeTimeoutMs ?? Number(process.env.PDF_MODEL_SMOKE_TIMEOUT_MS ?? 120000);
  return Number.isFinite(n) && n > 0 ? n : 120000;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Add or update one provider. Validates → smokes every model → backs up →
 *  swaps atomically. Nothing is written when validation or any smoke fails. */
export async function opsModelUpsert(stateDir: string, patch: any, opts: ModelAdminOpts = {}) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch))
    throw new ModelAdminError("model patch must be a JSON object", 422);
  const id = typeof patch.id === "string" ? patch.id : typeof patch.provider === "string" ? patch.provider : "";
  if (!PROVIDER_ID_RE.test(id))
    throw new ModelAdminError(
      `provider id must be 1-64 characters of letters, digits, ".", "_" or "-" (got ${JSON.stringify(id)})`,
      422
    );
  if (!acquireModelLock(stateDir)) throw new ModelAdminError("another model change is already in progress", 409);
  try {
    const { path, raw } = readModelsFile();
    // own-property check: ids like "constructor"/"toString" must not inherit
    // Object.prototype values and slip past the creation guards
    const existing = Object.hasOwn(raw.providers, id) ? raw.providers[id] : undefined;
    // The dashboard may create a provider, but only one that cannot borrow an
    // existing credential: the request must carry a literal inline key (no
    // $ENV / !command — those stay operator-only), and the id must not be a
    // pi built-in or already present in auth.json (pi resolves those before
    // models.json, so a colliding id could send that stored credential to a
    // freshly supplied baseUrl).
    if (opts.operator === false && !existing) {
      const literalKey = typeof patch.apiKey === "string" ? patch.apiKey.trim() : "";
      if (!literalKey)
        throw new ModelAdminError(
          "creating a provider from the dashboard requires a literal inline apiKey — env references, keyless/OAuth providers and built-in ids need the operator key",
          422
        );
      // an optional operator allowlist for where a dashboard-created provider
      // may send stage traffic; unset = any HTTPS host (see design-decisions)
      const hosts = allowedModelHosts();
      if (hosts.length > 0) {
        let host = "";
        try {
          host = new URL(String(patch.baseUrl)).hostname.toLowerCase();
        } catch {
          // validateBaseUrl reports the malformed URL below
        }
        if (!host || !hostMatches(host, hosts))
          throw new ModelAdminError(
            `baseUrl host ${host || "(invalid)"} is not in PDF_MODEL_HOSTS — the operator must allow it in factoryd.env before the dashboard can create this provider`,
            422
          );
      }
      const lower = id.toLowerCase();
      if (readAuthProviderIds(path).has(lower))
        throw new ModelAdminError(
          `provider id "${id}" already has an auth.json credential — creating it from the dashboard could send that stored credential to the new baseUrl; use the operator key or a different id`,
          422
        );
      // live guard: a pi that knows this id already has a credential for it
      // (models.json entries are excluded by the `!existing` check); reading
      // pi's own roster replaces a hardcoded built-in provider list
      if ((await piAvailableProviderIds()).has(lower))
        throw new ModelAdminError(
          `provider id "${id}" is a pi built-in or available to pi (it already has a stored or environment credential) — creating it from the dashboard could send that credential to the new baseUrl; use the operator key or a different id`,
          422
        );
    }
    const { provider, warnings } = validateProviderPatch(id, patch, existing, {
      providers: raw.providers ?? {},
      operator: opts.operator !== false,
    });
    // replacing the models array must not silently drop an id a repo routes
    // to: the next lap would fail at the provider with an unlisted model
    if (existing) {
      const kept = new Set(provider.models.map((m) => m.id));
      const existingModels = Array.isArray(existing.models) ? existing.models : [];
      const removed = existingModels.map((m: any) => String(m.id)).filter((mid: string) => !kept.has(mid));
      if (removed.length > 0) {
        const refs = modelReferences(stateDir, id, new Set(removed));
        if (refs.length > 0) {
          const where = refs.slice(0, 12).map((r) => `${r.slug}:${r.where} (${r.model})`).join(", ");
          throw new ModelAdminError(
            `model(s) ${removed.join(", ")} under provider "${id}" are still referenced (${where}${refs.length > 12 ? `, +${refs.length - 12} more` : ""}) — update those repo configs first`,
            422,
            { references: refs }
          );
        }
      }
    }
    // a repo that names this provider keeps its thinking level in config.json;
    // a new thinkingLevelMap that sends that level to null would silently run
    // with no reasoning. Reject the edit and name the repo.
    const keptIds = new Set(provider.models.map((m) => m.id));
    for (const ref of modelReferences(stateDir, id, keptIds)) {
      if (!ref.thinking) continue;
      const model = provider.models.find((m) => m.id === ref.model)!;
      if (!model.thinkingLevelMap) continue;
      const mapped = model.thinkingLevelMap[ref.thinking];
      if (mapped === null || mapped === undefined) {
        throw new ModelAdminError(
          `${id}/${ref.model} no longer supports thinking "${ref.thinking}", but ${ref.slug}:${ref.where} still uses it — update that repo config or restore the level before saving`,
          422,
          { references: [ref] }
        );
      }
    }
    const next = { ...raw, providers: { ...raw.providers, [id]: provider } };
    const smokeResults: ModelSmokeResult[] = [];
    if (opts.smoke !== false && patch.smoke !== false) {
      const candidateDir = mkdtempSync(join(tmpdir(), "pdf-models-candidate-"));
      const candidatePath = join(candidateDir, "models.json");
      try {
        writeFileSync(candidatePath, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
        chmodSync(candidatePath, 0o600);
        const runSmoke = opts.runSmoke ?? runModelSmoke;
        // run a few smokes at once so a multi-model provider stays inside the
        // HTTP idle window; results keep the model order for the report
        smokeResults.push(
          ...(await mapLimit(provider.models, 3, async (m) => {
            const thinking = preferredThinking(m);
            return runSmoke({
              spec: { provider: id, model: m.id, ...(thinking ? { thinking } : {}) },
              modelsPath: candidatePath,
              authDir: dirname(path),
              timeoutMs: smokeTimeout(opts),
            });
          }))
        );
      } finally {
        rmSync(candidateDir, { recursive: true, force: true });
      }
      const failed = smokeResults.filter((r) => !r.ok);
      if (failed.length > 0) {
        const why = failed
          .map((r) => `${r.provider}/${r.model}${r.thinking ? `:${r.thinking}` : ""}: ${r.error ?? "failed"}`)
          .join(" | ")
          .slice(0, 900);
        throw new ModelAdminError(
          `model smoke failed for ${failed.length}/${smokeResults.length} model(s) — nothing written: ${why}`,
          422,
          { smoke: smokeResults }
        );
      }
    } else {
      warnings.push("smoke skipped — the model was written without a live call");
    }
    const backup = backupModels(path);
    writeModelsAtomic(path, next);
    receipt(
      stateDir,
      `models: provider "${id}" ${existing ? "updated" : "added"} (${provider.models.length} model(s)${
        smokeResults.length ? `, ${smokeResults.filter((r) => r.ok).length} smoked` : ", smoke skipped"
      })`
    );
    return { ok: true, provider: publicProvider(id, provider), smoke: smokeResults, backup, warnings };
  } finally {
    releaseModelLock(stateDir);
  }
}

/** Repo configs that name a provider (default, stage override or fallback). */
function providerReferences(stateDir: string, id: string): { slug: string; where: string }[] {
  const refs: { slug: string; where: string }[] = [];
  const reposDir = join(stateDir, "repos");
  if (!existsSync(reposDir)) return refs;
  for (const slug of readdirSync(reposDir)) {
    const p = join(reposDir, slug, "config.json");
    if (!existsSync(p)) continue;
    let cfg: any;
    try {
      cfg = JSON.parse(readFileSync(p, "utf8"));
    } catch {
      continue;
    }
    for (const [stage, entry] of Object.entries<any>(cfg?.models ?? {})) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      if (entry.provider === id) refs.push({ slug, where: `models.${stage}` });
      for (const f of entry.fallback ?? []) {
        if (typeof f === "string" && f.split("/")[0] === id) refs.push({ slug, where: `models.${stage}.fallback` });
      }
    }
  }
  return refs;
}

/** Repo configs that route to one of these provider/model ids (default,
 *  per-stage or fallback). Used when a provider edit removes models. */
function modelReferences(
  stateDir: string,
  providerId: string,
  modelIds: Set<string>
): { slug: string; where: string; model: string; thinking?: string }[] {
  const refs: { slug: string; where: string; model: string; thinking?: string }[] = [];
  const reposDir = join(stateDir, "repos");
  if (!existsSync(reposDir)) return refs;
  for (const slug of readdirSync(reposDir)) {
    const p = join(reposDir, slug, "config.json");
    if (!existsSync(p)) continue;
    let cfg: any;
    try {
      cfg = JSON.parse(readFileSync(p, "utf8"));
    } catch {
      continue;
    }
    for (const [stage, entry] of Object.entries<any>(cfg?.models ?? {})) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      if (entry.provider === providerId && typeof entry.model === "string" && modelIds.has(entry.model))
        refs.push({
          slug,
          where: `models.${stage}`,
          model: entry.model,
          ...(typeof entry.thinking === "string" ? { thinking: entry.thinking } : {}),
        });
      for (const f of entry.fallback ?? []) {
        if (typeof f !== "string") continue;
        try {
          const spec = parseModelString(f);
          if (spec.provider === providerId && modelIds.has(spec.model))
            refs.push({
              slug,
              where: `models.${stage}.fallback`,
              model: spec.model,
              ...(spec.thinking ? { thinking: spec.thinking } : {}),
            });
        } catch {
          // malformed fallback strings already fail config validation
        }
      }
    }
  }
  return refs;
}

/** Remove a provider. Refused while any repo config still routes to it, and
 *  when it is the last one — either would turn every lap into a spawn error. */
export async function opsModelDelete(stateDir: string, providerId: string) {
  if (typeof providerId !== "string" || !PROVIDER_ID_RE.test(providerId))
    throw new ModelAdminError(`invalid provider id ${JSON.stringify(providerId)}`, 422);
  if (!acquireModelLock(stateDir)) throw new ModelAdminError("another model change is already in progress", 409);
  try {
    const { path, raw } = readModelsFile();
    if (!Object.hasOwn(raw.providers, providerId))
      throw new ModelAdminError(`provider "${providerId}" is not in models.json`, 404);
    const refs = providerReferences(stateDir, providerId);
    if (refs.length > 0) {
      const where = refs.slice(0, 12).map((r) => `${r.slug}:${r.where}`).join(", ");
      throw new ModelAdminError(
        `provider "${providerId}" is still in use (${where}${refs.length > 12 ? `, +${refs.length - 12} more` : ""}) — update those repo configs first`,
        422,
        { references: refs }
      );
    }
    const remaining = Object.keys(raw.providers).filter((id) => id !== providerId);
    if (remaining.length === 0)
      throw new ModelAdminError(`refusing to remove the last provider — add another provider first`, 422);
    const backup = backupModels(path);
    delete raw.providers[providerId];
    writeModelsAtomic(path, raw);
    receipt(stateDir, `models: provider "${providerId}" removed (${remaining.length} remain)`);
    return { ok: true, removed: providerId, backup, providers: remaining };
  } finally {
    releaseModelLock(stateDir);
  }
}

/** Smoke one model already in the live roster. Used by the dashboard's
 *  per-model "Test" button; unknown providers/models are 404s. */
export async function opsModelSmoke(stateDir: string, spec: any, opts: ModelAdminOpts = {}) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec))
    throw new ModelAdminError("smoke body must be {provider, model, thinking?}", 422);
  if (typeof spec.provider !== "string" || !spec.provider)
    throw new ModelAdminError("smoke body must set provider", 422);
  if (typeof spec.model !== "string" || !spec.model) throw new ModelAdminError("smoke body must set model", 422);
  if (spec.thinking !== undefined && typeof spec.thinking !== "string")
    throw new ModelAdminError("smoke thinking must be a string", 422);
  const { path, raw } = readModelsFile();
  const provider = Object.hasOwn(raw.providers, spec.provider) ? raw.providers[spec.provider] : undefined;
  if (!provider) throw new ModelAdminError(`provider "${spec.provider}" is not in models.json`, 404);
  const entry = (provider.models ?? []).find((m: any) => m.id === spec.model);
  if (!entry) throw new ModelAdminError(`model "${spec.model}" is not listed under provider "${spec.provider}"`, 404);
  if (spec.thinking && entry.thinkingLevelMap) {
    const mapped = entry.thinkingLevelMap[spec.thinking];
    if (mapped === null || mapped === undefined)
      throw new ModelAdminError(
        `thinking "${spec.thinking}" is not supported by ${spec.provider}/${spec.model} (supported: ${Object.entries(
          entry.thinkingLevelMap
        )
          .filter(([, v]) => v !== null)
          .map(([k]) => k)
          .join(",")})`,
        422
      );
  }
  const thinking = spec.thinking ?? preferredThinking(entry);
  const runSmoke = opts.runSmoke ?? runModelSmoke;
  const result = await runSmoke({
    spec: { provider: spec.provider, model: spec.model, ...(thinking ? { thinking } : {}) },
    modelsPath: path,
    authDir: dirname(path),
    timeoutMs: smokeTimeout(opts),
  });
  receipt(
    stateDir,
    `model smoke: ${spec.provider}/${spec.model}${thinking ? `:${thinking}` : ""} ${result.ok ? `OK (${result.latency_ms}ms)` : `FAILED (${result.error ?? "unknown error"})`}`
  );
  return result;
}

// ── model detection (the dashboard's paste-a-slug helper) ──────────────────
//
// Pasted slugs are resolved against four sources, in precedence order:
//
//   1. the live roster — an existing provider's model entry, the only source
//      that can carry a custom thinkingLevelMap verbatim;
//   2. the provider's own /models endpoint — OpenRouter and friends expose
//      context_length / max_completion_tokens there;
//   3. models.dev (open source, public) — limit.context / limit.output,
//      reasoning, whichever effort levels the model accepts, modalities, cost;
//   4. `pi --list-models <slug>` — the factory's own pi runtime, a last
//      resort for a model the live roster has not seen.
//
// Detection is READ-ONLY. The one sensitive operation is the provider probe:
// it sends a key to a baseUrl. A stored key is reused ONLY when the probe's
// baseUrl is byte-identical to the provider's stored baseUrl (after trailing
// slashes), so a scoped dashboard key can never point an existing credential
// at a new host through the detector. A literal key typed into the form is
// used as-is; env references and `!command` keys are never resolved here.

export type ModelDetectSource = "roster" | "provider" | "models.dev" | "pi";

export interface ModelDetectInput {
  slug: string;
  /** the provider being edited; lets detection reuse its stored key at the
   *  same baseUrl (a changed baseUrl never receives the stored key) */
  providerId?: string;
  baseUrl?: string;
  api?: string;
  /** a literal key typed into the form; env/command references are not executed */
  apiKey?: string;
}

export interface ModelDetectResult {
  slug: string;
  found: boolean;
  sources: ModelDetectSource[];
  matched?: { provider: string; model: string; name?: string };
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: string[];
  cost?: Record<string, number>;
  thinkingLevelMap?: Record<string, string | null>;
  thinking?: { supported: string[]; unsupported: string[] };
  notes: string[];
}

export interface ModelDetectOpts {
  /** injected catalog with models.dev's shape (tests / an offline mirror) */
  catalog?: any;
  /** injected fetch for both the catalog and a provider probe */
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  /** injected `pi --list-models` output (tests); null = no pi fallback */
  piListModels?: (slug: string) => Promise<string | null>;
  /** true = operator key, unrestricted; omitted/false = scoped dashboard
   *  key, so a probe with a caller-supplied key must respect PDF_MODEL_HOSTS
   *  exactly like a dashboard-created provider. Defaults to the restricted
   *  path so a caller that forgets the flag cannot gain the privileged one. */
  operator?: boolean;
  now?: () => number;
}

const MODELS_DEV_URL = "https://models.dev/api.json";
const CATALOG_TTL_MS = 6 * 3_600_000;
const CATALOG_RETRY_MS = 5 * 60_000;
let catalogCache: { at: number; data: any } | null = null;
let catalogError: { at: number; message: string } | null = null;
/** a cold daemon can receive several detections at once; they all wait on
 *  the same download instead of each pulling the ~7 MB catalog */
let catalogInflight: Promise<{ data: any | null; error?: string }> | null = null;

/** tests run in one process: a cached catalog (or failure) must not leak
 *  between suites that inject different fixtures */
export function resetModelDetectionCache() {
  catalogCache = null;
  catalogError = null;
  catalogInflight = null;
}

const tokenCount = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;

function hostOf(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return new URL(raw).host.toLowerCase();
  } catch {
    return null;
  }
}

const normBase = (raw: string) => raw.trim().replace(/\/+$/, "");

function normalizeThinkingMap(raw: any): Record<string, string | null> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string | null> = {};
  for (const level of THINKING_LEVELS) {
    const v = (raw as any)[level];
    if (v === null) out[level] = null;
    else if (typeof v === "string" && v) out[level] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function thinkingView(map: Record<string, string | null>): { supported: string[]; unsupported: string[] } {
  return {
    supported: Object.entries(map).filter(([, v]) => v !== null).map(([k]) => k),
    unsupported: Object.entries(map).filter(([, v]) => v === null).map(([k]) => k),
  };
}

/** models.dev's reasoning_options: [{type:"effort", values:["low","high","max"]},
 *  {type:"toggle"}]. The effort values ARE pi's level names, so the map can be
 *  exact rather than a preset guess. `none` is pi's "off" level. A toggle-only
 *  model deliberately yields no map: it reasons, but it has no named levels. */
function catalogThinking(m: any): Record<string, string | null> | undefined {
  if (m?.reasoning !== true) return undefined;
  const opts = Array.isArray(m.reasoning_options) ? m.reasoning_options : [];
  const effort = opts.find((o: any) => o?.type === "effort" && Array.isArray(o.values))?.values as unknown[] | undefined;
  if (!effort) return undefined;
  const values = new Set(effort.filter((v): v is string => typeof v === "string"));
  const map: Record<string, string | null> = {};
  for (const level of THINKING_LEVELS) {
    if (level === "off") map.off = values.has("none") ? "none" : null;
    else map[level] = values.has(level) ? level : null;
  }
  return map;
}

/** models.dev uses snake_case cost keys; pi's model entries use camelCase and
 *  require ALL FOUR keys when cost is present. Fill missing prices with 0 so a
 *  partial catalog entry cannot write a models.json pi refuses to load (which
 *  surfaces as a misleading "Unknown provider" from the smoke). */
function catalogCost(c: any): Record<string, number> | undefined {
  if (!c || typeof c !== "object" || Array.isArray(c)) return undefined;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  return {
    input: num(c.input),
    output: num(c.output),
    cacheRead: num(c.cacheRead ?? c.cache_read),
    cacheWrite: num(c.cacheWrite ?? c.cache_write),
  };
}

function rosterModelFor(models: any, slug: string): ModelFileEntry | undefined {
  if (!Array.isArray(models)) return undefined;
  const bare = slug.split("/").pop() ?? slug;
  return models.find(
    (m: any) =>
      typeof m?.id === "string" &&
      (m.id === slug || m.id.split("/").pop() === slug || m.id.split("/").pop() === bare)
  );
}

function applyRosterModel(result: ModelDetectResult, m: ModelFileEntry) {
  result.contextWindow ??= tokenCount(m.contextWindow);
  result.maxTokens ??= tokenCount(m.maxTokens);
  if (typeof m.reasoning === "boolean") result.reasoning ??= m.reasoning;
  if (!result.input && Array.isArray(m.input)) result.input = piInputModalities(m.input) ?? [];
  const cost = catalogCost(m.cost);
  if (cost) result.cost ??= cost;
  const map = normalizeThinkingMap(m.thinkingLevelMap);
  if (map) {
    result.thinkingLevelMap ??= map;
    result.reasoning ??= true;
  }
}

function applyCatalogModel(result: ModelDetectResult, m: any) {
  const limit = m?.limit ?? {};
  result.contextWindow ??= tokenCount(limit.context);
  result.maxTokens ??= tokenCount(limit.output);
  if (typeof m?.reasoning === "boolean") result.reasoning ??= m.reasoning;
  const input = m?.modalities?.input;
  if (!result.input && Array.isArray(input)) result.input = piInputModalities(input) ?? [];
  const cost = catalogCost(m?.cost);
  if (cost) result.cost ??= cost;
  // a roster entry that explicitly says reasoning:false is authoritative:
  // never attach a catalog level map to a model the roster says cannot think
  if (result.reasoning !== false) {
    const map = catalogThinking(m);
    if (map) {
      result.thinkingLevelMap ??= map;
      result.reasoning ??= true;
    }
  }
}

function applyProviderEntry(result: ModelDetectResult, entry: any) {
  result.contextWindow ??=
    tokenCount(entry.context_length) ??
    tokenCount(entry.context_window) ??
    tokenCount(entry.contextWindow) ??
    tokenCount(entry.max_context_length) ??
    tokenCount(entry.top_provider?.context_length);
  result.maxTokens ??=
    tokenCount(entry.max_tokens) ??
    tokenCount(entry.max_output_tokens) ??
    tokenCount(entry.max_completion_tokens) ??
    tokenCount(entry.top_provider?.max_completion_tokens);
  const input = entry.architecture?.input_modalities ?? entry.input_modalities ?? entry.modalities?.input;
  if (!result.input && Array.isArray(input)) result.input = piInputModalities(input) ?? [];
  if (result.reasoning === undefined) {
    const params = Array.isArray(entry.supported_parameters) ? entry.supported_parameters : [];
    if (typeof entry.reasoning === "boolean") result.reasoning = entry.reasoning;
    else if (params.includes("reasoning") || params.includes("include_reasoning")) result.reasoning = true;
  }
}

interface CatalogMatch {
  score: number;
  providerId: string;
  providerName: string;
  modelId: string;
  model: any;
}

/** Rank catalog entries: an exact provider/model id beats a bare-id suffix,
 *  a provider-id hint beats a random provider, and the provider whose api URL
 *  matches the form's baseUrl host gets a nudge. Stable ties keep detection
 *  deterministic. */
function catalogLookup(data: any, slug: string, hints: { providerId?: string; baseUrl?: string }): CatalogMatch[] {
  if (!data || typeof data !== "object" || Array.isArray(data)) return [];
  const bare = slug.split("/").pop() ?? slug;
  const prefix = slug.includes("/") ? slug.slice(0, slug.indexOf("/")) : undefined;
  const hintHost = hostOf(hints.baseUrl);
  const matches: CatalogMatch[] = [];
  for (const [pid, prov] of Object.entries(data as Record<string, any>)) {
    const p = prov as any;
    if (!p || typeof p !== "object") continue;
    const pname = typeof p.name === "string" ? p.name : pid;
    const host = hostOf(p.api);
    const models = p.models;
    if (!models || typeof models !== "object" || Array.isArray(models)) continue;
    for (const [mid, raw] of Object.entries(models as Record<string, any>)) {
      const m = raw as any;
      if (!m || typeof m !== "object") continue;
      const modelBare = mid.split("/").pop() ?? mid;
      let score: number;
      if (mid === slug) score = 100;
      else if (modelBare === slug) score = 80;
      else if (modelBare === bare) score = 60;
      else continue;
      if (
        hints.providerId &&
        (pid.toLowerCase() === hints.providerId.toLowerCase() || pname.toLowerCase() === hints.providerId.toLowerCase())
      )
        score += 30;
      if (prefix && (pid.toLowerCase() === prefix.toLowerCase() || pname.toLowerCase() === prefix.toLowerCase())) score += 25;
      if (hintHost && host && hintHost === host) score += 20;
      const limit = m.limit;
      if (limit && (tokenCount(limit.context) || tokenCount(limit.output))) score += 3;
      if (Array.isArray(m.reasoning_options) && m.reasoning_options.length > 0) score += 2;
      matches.push({ score, providerId: pid, providerName: pname, modelId: mid, model: m });
    }
  }
  return matches.sort(
    (a, b) =>
      b.score - a.score ||
      a.providerId.localeCompare(b.providerId) ||
      a.modelId.localeCompare(b.modelId)
  );
}

/** One catalog fetch per process (6h) and a short negative cache: the paste
 *  detector must not hammer models.dev, and an offline factory must still get
 *  the roster/provider sources without waiting 10s per keystroke. A cold
 *  process with several concurrent detections shares one in-flight download. */
async function loadCatalog(opts: ModelDetectOpts): Promise<{ data: any | null; error?: string }> {
  if (opts.catalog !== undefined) return { data: opts.catalog };
  const now = opts.now?.() ?? Date.now();
  if (catalogCache && now - catalogCache.at < CATALOG_TTL_MS) return { data: catalogCache.data };
  if (catalogError && now - catalogError.at < CATALOG_RETRY_MS) return { data: null, error: catalogError.message };
  if (catalogInflight) return catalogInflight;
  const url = process.env.PDF_MODELS_CATALOG_URL || MODELS_DEV_URL;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const download = (async (): Promise<{ data: any | null; error?: string }> => {
    try {
      const res = await fetchImpl(url, {
        headers: { accept: "application/json" },
        // a hard cap on the network wait; the catalog is ~7 MB
        signal: AbortSignal.timeout(10_000),
        redirect: "follow",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (text.length > 40_000_000) throw new Error("catalog larger than 40 MB");
      const data = JSON.parse(text);
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("catalog is not an object");
      catalogCache = { at: now, data };
      catalogError = null;
      return { data };
    } catch (e: any) {
      const message = `models.dev catalog unavailable (${String(e?.message ?? e).slice(0, 160)})`;
      catalogError = { at: now, message };
      return { data: null, error: message };
    }
  })();
  catalogInflight = download.finally(() => {
    catalogInflight = null;
  });
  return catalogInflight;
}

function probeKeyFor(
  input: ModelDetectInput,
  existing: any,
  baseUrl: string
): { key?: string; note?: string } {
  const typed = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  if (typed) {
    // env/command references are not exec'd by a read-only detector; saving
    // the provider is the only path that resolves them
    if (typed.startsWith("$") || typed.startsWith("!"))
      return { note: "env/command key references are not probed — enter a literal key or save the provider first" };
    return { key: typed };
  }
  if (!existing) return { note: "no key in the form — provider probe skipped" };
  // the stored key belongs to the stored host only. This is the same rule the
  // model admin applies on save: a baseUrl change requires re-entering the key.
  if (normBase(String(existing.baseUrl ?? "")) !== normBase(baseUrl))
    return { note: "base URL changed — re-enter the key to probe the provider" };
  const raw = existing.apiKey;
  if (typeof raw !== "string" || !raw) return { note: "the provider has no key on file to probe with" };
  if (raw.startsWith("$") && raw.length > 1) {
    const name = raw.slice(1);
    const value = process.env[name];
    return value ? { key: value } : { note: `env key ${name} is not set in the daemon environment` };
  }
  if (raw.startsWith("!")) return { note: "command-backed provider keys are not executed by detection" };
  return { key: raw };
}

function modelsEndpoint(baseUrl: string, api: string): string {
  const base = normBase(baseUrl);
  if (/\/models$/.test(base)) return base;
  // Anthropic's Models API lives under /v1 even when the base URL omits it
  if (resolveModelDialect(api)?.path === "/messages")
    return /\/v\d+$/.test(base) ? `${base}/models` : `${base}/v1/models`;
  return `${base}/models`;
}

async function probeProvider(
  args: { baseUrl: string; api: string; key: string; slug: string },
  opts: ModelDetectOpts
): Promise<{ entry?: any; note?: string }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const headers: Record<string, string> = { accept: "application/json" };
  if (resolveModelDialect(args.api)?.path === "/messages") {
    headers["x-api-key"] = args.key;
    headers["anthropic-version"] = "2023-06-01";
  } else {
    headers.authorization = `Bearer ${args.key}`;
  }
  let res: Response;
  try {
    res = await fetchImpl(modelsEndpoint(args.baseUrl, args.api), {
      headers,
      // never follow a redirect with a credential attached
      redirect: "manual",
      signal: AbortSignal.timeout(8_000),
    });
  } catch (e: any) {
    return { note: `provider /models probe failed (${String(e?.message ?? e).slice(0, 120)})` };
  }
  if (res.status >= 300 && res.status < 400)
    return { note: `provider /models redirected (HTTP ${res.status}) — not followed` };
  if (!res.ok) return { note: `provider /models answered HTTP ${res.status}` };
  let body: any;
  try {
    const text = await res.text();
    if (text.length > 4_000_000) return { note: "provider /models answer too large" };
    body = JSON.parse(text);
  } catch {
    return { note: "provider /models answered non-JSON" };
  }
  const list: any[] = Array.isArray(body)
    ? body
    : Array.isArray(body?.data)
      ? body.data
      : Array.isArray(body?.models)
        ? body.models
        : [];
  const bare = args.slug.split("/").pop();
  const entry = list.find((e: any) => {
    if (!e || typeof e.id !== "string") return false;
    const idBare = e.id.split("/").pop();
    return e.id === args.slug || idBare === args.slug || idBare === bare;
  });
  return entry ? { entry } : { note: `provider /models did not list ${args.slug}` };
}

interface PiModelRow {
  provider: string;
  model: string;
  context?: number;
  maxOut?: number;
  thinking: boolean;
  images: boolean;
}

function parseTokenCount(raw: string): number | undefined {
  const m = /^([0-9]+(?:\.[0-9]+)?)([KM])?$/i.exec(raw.trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return undefined;
  const unit = m[2]?.toUpperCase();
  return Math.round(n * (unit === "K" ? 1_000 : unit === "M" ? 1_000_000 : 1));
}

function parsePiModels(text: string): PiModelRow[] {
  const clean = text.replace(/\x1b\[[0-9;]*m/g, "");
  const lines = clean.split(/\r?\n/);
  const header = lines.findIndex((l) => /^\s*provider\s+model\s+context\s+max-out\s+thinking\s+images/i.test(l));
  if (header < 0) return [];
  const rows: PiModelRow[] = [];
  for (const line of lines.slice(header + 1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5) continue;
    rows.push({
      provider: cols[0],
      model: cols[1],
      context: parseTokenCount(cols[2]),
      maxOut: parseTokenCount(cols[3]),
      thinking: cols[4]?.toLowerCase() === "yes",
      images: cols[5]?.toLowerCase() === "yes",
    });
  }
  return rows;
}

async function piProbe(
  slug: string,
  hints: { providerId?: string },
  opts: ModelDetectOpts
): Promise<PiModelRow | undefined> {
  let text: string | null = null;
  if (opts.piListModels) text = await opts.piListModels(slug).catch(() => null);
  else {
    const res = await sh([process.env.PDF_PI_BINARY ?? "pi", "--list-models", slug], { timeoutMs: 10_000 });
    if (res.code === 0 && !res.timedOut) text = res.stdout;
  }
  if (!text) return undefined;
  const rows = parsePiModels(text);
  const bare = slug.split("/").pop();
  const matches = rows.filter(
    (r) => r.model === slug || r.model.split("/").pop() === slug || r.model.split("/").pop() === bare
  );
  if (matches.length === 0) return undefined;
  return (
    matches.find((r) => !!hints.providerId && r.provider.toLowerCase() === hints.providerId.toLowerCase()) ?? matches[0]
  );
}

export async function opsModelDetect(input: ModelDetectInput, opts: ModelDetectOpts = {}): Promise<ModelDetectResult> {
  const slug = typeof input?.slug === "string" ? input.slug.trim() : "";
  if (!slug) throw new ModelAdminError("model slug is required", 422);
  // The slug reaches `pi --list-models <slug>` as an argv element. A leading
  // "-" would be parsed as a pi flag (--version, --extension=<path>, ...),
  // which is host code execution on the daemon's environment — exactly what
  // the scoped dashboard key must never reach. Keep the charset conservative;
  // no whitespace, no colon (pi's provider/model:thinking reserves it).
  if (!/^[A-Za-z0-9][A-Za-z0-9._/@+-]{0,199}$/.test(slug))
    throw new ModelAdminError(
      `model slug must be a single token starting with a letter or digit and containing only A-Z a-z 0-9 . _ / @ + - (got ${JSON.stringify(slug.slice(0, 80))})`,
      422
    );

  const result: ModelDetectResult = { slug, found: false, sources: [], notes: [] };

  let roster: any = null;
  try {
    roster = readModelsFile().raw;
  } catch (e: any) {
    result.notes.push(`roster unavailable: ${String(e?.message ?? e).slice(0, 160)}`);
  }
  const providerId =
    typeof input.providerId === "string" && input.providerId.trim() ? input.providerId.trim() : undefined;
  const existing =
    providerId && roster?.providers && Object.hasOwn(roster.providers, providerId)
      ? roster.providers[providerId]
      : undefined;
  const baseUrl =
    typeof input.baseUrl === "string" && input.baseUrl.trim()
      ? input.baseUrl.trim()
      : typeof existing?.baseUrl === "string"
        ? existing.baseUrl
        : undefined;
  const apiInput =
    typeof input.api === "string" && input.api.trim()
      ? input.api.trim()
      : typeof existing?.api === "string"
        ? existing.api
        : undefined;
  // internal probes use Pi's dialect token; the caller may send the path form
  const api = apiInput !== undefined ? resolveModelDialect(apiInput)?.piApi ?? apiInput : undefined;

  // 1. the live roster: authoritative for a model already configured under
  //    this provider, including a custom thinkingLevelMap
  const listed = existing ? rosterModelFor(existing.models, slug) : undefined;
  if (listed && providerId) {
    applyRosterModel(result, listed);
    result.sources.push("roster");
    result.matched = {
      provider: providerId,
      model: listed.id,
      ...(typeof listed.name === "string" ? { name: listed.name } : {}),
    };
  }

  // 2. the provider's own /models endpoint — its limits win over the catalog.
  //    A scoped dashboard key may send a literal key only to a host the
  //    dashboard could create a provider on (PDF_MODEL_HOSTS when set) or to
  //    the existing provider's own base URL; the operator key is unrestricted.
  //    `operator` defaults to restricted: only the operator route opts in.
  const sameBaseAsExisting = !!existing && normBase(String(existing.baseUrl ?? "")) === normBase(baseUrl ?? "");
  let probeBlocked = false;
  if (baseUrl && api && opts.operator !== true) {
    const typed = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
    if (typed && !typed.startsWith("$") && !typed.startsWith("!") && !sameBaseAsExisting) {
      const allow = allowedModelHosts();
      let host = "";
      try {
        host = new URL(baseUrl).hostname.toLowerCase();
      } catch {
        // validateBaseUrl below names the malformed URL precisely
      }
      if (allow.length > 0 && !hostMatches(host, allow)) {
        probeBlocked = true;
        result.notes.push(`provider probe skipped: ${host || baseUrl} is outside PDF_MODEL_HOSTS`);
      }
    }
  }
  if (baseUrl && api && !probeBlocked) {
    const probe = probeKeyFor(input, existing, baseUrl);
    if (probe.key) {
      // a half-typed or public-http base URL must not abort the whole
      // detection: the roster and models.dev results do not need it
      let validBase = true;
      try {
        validateBaseUrl(baseUrl);
      } catch (e: any) {
        validBase = false;
        result.notes.push(`provider probe skipped: ${String(e?.message ?? e).slice(0, 200)}`);
      }
      if (validBase) {
        const r = await probeProvider({ baseUrl, api, key: probe.key, slug }, opts);
        if (r.entry) {
          applyProviderEntry(result, r.entry);
          result.sources.push("provider");
          result.matched ??= { provider: providerId ?? "provider", model: slug };
        } else if (r.note) result.notes.push(r.note);
      }
    } else if (probe.note) result.notes.push(probe.note);
  } else if (baseUrl && !api) {
    result.notes.push("no API dialect in the form — provider probe skipped");
  }

  // 3. models.dev — the broadest source; fills whatever the first two lacked
  const catalog = await loadCatalog(opts);
  if (catalog.data) {
    const matches = catalogLookup(catalog.data, slug, { providerId, baseUrl });
    const top = matches[0];
    if (top) {
      applyCatalogModel(result, top.model);
      result.sources.push("models.dev");
      result.matched ??= {
        provider: top.providerId,
        model: top.modelId,
        ...(typeof top.model.name === "string" ? { name: top.model.name } : {}),
      };
      if (matches.filter((m) => m.score === top.score).length > 1)
        result.notes.push(`multiple models.dev matches — using ${top.providerId}/${top.modelId}`);
    } else {
      result.notes.push(`no models.dev catalog match for ${slug}`);
    }
  } else if (catalog.error) {
    result.notes.push(catalog.error);
  }

  // 4. pi's own model list, only when nothing above recognized the model
  if (
    !result.matched &&
    result.contextWindow === undefined &&
    result.maxTokens === undefined &&
    result.reasoning === undefined
  ) {
    const row = await piProbe(slug, { providerId }, opts);
    if (row) {
      result.contextWindow ??= row.context;
      result.maxTokens ??= row.maxOut;
      result.reasoning ??= row.thinking;
      if (row.images && !result.input) result.input = ["text", "image"];
      result.sources.push("pi");
      result.matched = { provider: row.provider, model: row.model };
      result.notes.push("matched pi's model list — it carries no thinking-level map, set the levels manually");
    }
  }

  if (result.thinkingLevelMap) result.thinking = thinkingView(result.thinkingLevelMap);
  result.found =
    !!result.matched ||
    result.contextWindow !== undefined ||
    result.maxTokens !== undefined ||
    result.reasoning !== undefined ||
    !!result.thinkingLevelMap;
  return result;
}
