import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { sh } from "./sh";

/**
 * E2E evidence: the screenshots the authored browser suite already captures,
 * plus the success tour, collected per run, stored outside the product repo,
 * and published as short-lived URLs the PR evidence comment can embed.
 *
 * Layout (state/repos/<slug>/evidence/<run>/):
 *   report.json      the parsed e2e summary (what the gate saw)
 *   manifest.json    per-test results, artifact list, tour routes
 *   artifacts/**     screenshots the runner attached to attempts
 *   tour/**          the success-tour captures (agent-browser)
 *
 * Publishing is deliberately best-effort: a missing bucket or a failed
 * upload is a note in the comment, never a lap failure. The images are
 * product UI, not secrets, but the URLs are bearer tokens with a short TTL.
 */

export interface EvidenceTest {
  file: string;
  testId: string;
  status: string;
  durationMs?: number;
  attempts?: number;
  error?: string;
}

export interface EvidenceSuite {
  status: string;
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
  tests: EvidenceTest[];
  failures: { file: string; testId: string; status: string; error?: string }[];
  /** artifacts exactly as the runner reported them (paths relative to .e2e) */
  artifacts: EvidenceArtifact[];
}

export interface EvidenceArtifact {
  kind: string;
  /** path relative to the e2e run dir (`.e2e`), as the report names it */
  path: string;
  size?: number;
  sha256?: string;
  testId: string;
  status: string;
  /** path inside the evidence run dir, e.g. "artifacts/001-failure.png" */
  storedPath?: string;
}

export interface EvidenceShot {
  route: string;
  name: string;
  /** path inside the evidence run dir, e.g. "tour/01-home.png" */
  path: string;
  viewport: "desktop" | "mobile";
  bytes?: number;
}

export interface EvidenceManifest {
  schema: 1;
  slug: string;
  run: string;
  kind: "verify" | "acceptance";
  issue?: number;
  attempt?: number;
  head?: string;
  at: string;
  suite: EvidenceSuite | null;
  artifacts: EvidenceArtifact[];
  tour: EvidenceShot[];
  notes: string[];
}

export interface EvidenceBundle {
  run: string;
  dir: string;
  manifest: EvidenceManifest;
  /** storedPath → presigned/public URL; empty when no bucket is configured */
  urls: Record<string, string>;
  /** why images are not inline (missing bucket, upload errors), when so */
  publishNote?: string;
}

const DAY_MS = 86_400_000;
export const EVIDENCE_MAX_BYTES = 20 * 1024 * 1024;

export const evidenceRoot = (stateDir: string, slug: string) => join(stateDir, "repos", slug, "evidence");

const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");

/** Run ids sort by time; keep the prefix stable for prune + forensics. */
export function newEvidenceRun(kind: "verify" | "acceptance", opts: { lap?: number; attempt?: number } = {}): string {
  if (kind === "acceptance") return `acceptance-${stamp()}`;
  return `verify-${opts.lap ?? 0}-${opts.attempt ?? 1}-${stamp()}`;
}

export function evidenceDir(stateDir: string, slug: string, run: string): string {
  return join(evidenceRoot(stateDir, slug), run);
}

function writeJsonAtomic(path: string, value: unknown) {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, path);
}

/** A report path is untrusted input from the runner: never resolve outside
 *  the run dir. */
export function safeRelPath(p: string): string | null {
  const norm = String(p ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
  if (!norm || norm.startsWith("/") || norm.split("/").some((s) => s === "..")) return null;
  return norm;
}

const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "shot";

export function sha256(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Copy the runner's screenshot artifacts out of the live `.e2e` tree before
 * it is wiped by the next run. Only screenshots by default (video/trace are
 * large and rarely useful inline); oversized files are skipped, not failed.
 */
export function collectArtifacts(opts: {
  sourceRoot: string;
  artifacts: EvidenceArtifact[];
  runDir: string;
  includeKinds?: string[];
  maxBytes?: number;
}): { artifacts: EvidenceArtifact[]; skipped: string[] } {
  const kinds = new Set(opts.includeKinds ?? ["screenshot"]);
  const maxBytes = opts.maxBytes ?? EVIDENCE_MAX_BYTES;
  const destDir = join(opts.runDir, "artifacts");
  mkdirSync(destDir, { recursive: true });
  const out: EvidenceArtifact[] = [];
  const skipped: string[] = [];
  let total = 0;
  for (const [i, a] of opts.artifacts.entries()) {
    if (!kinds.has(a.kind)) continue;
    const rel = safeRelPath(a.path);
    if (!rel) {
      skipped.push(`${a.testId}: unsafe artifact path ${a.path}`);
      continue;
    }
    const src = join(opts.sourceRoot, rel);
    if (!existsSync(src)) {
      skipped.push(`${a.testId}: missing artifact ${rel}`);
      continue;
    }
    const size = statSync(src).size;
    if (total + size > maxBytes) {
      skipped.push(`${a.testId}: artifact ${rel} exceeds the ${Math.round(maxBytes / 1024 / 1024)}MB evidence cap`);
      continue;
    }
    const name = `${String(i + 1).padStart(3, "0")}-${safeName(basename(rel))}`;
    const dst = join(destDir, name);
    try {
      copyFileSync(src, dst);
    } catch (e) {
      skipped.push(`${a.testId}: could not copy ${rel}: ${e instanceof Error ? e.message : e}`);
      continue;
    }
    total += size;
    out.push({ ...a, size, storedPath: `artifacts/${name}` });
  }
  return { artifacts: out, skipped };
}

/** Unpack the framed tar the box lane prints (the `.e2e` tree). */
export async function extractTarBytes(bytes: Uint8Array, destDir: string): Promise<void> {
  mkdirSync(destDir, { recursive: true });
  const tmp = join(tmpdir(), `pdf-evidence-${process.pid}-${Date.now()}.tar.gz`);
  writeFileSync(tmp, bytes);
  try {
    // --no-same-owner: the box's uids are meaningless here; GNU tar already
    // refuses `..` members, and the tree comes from our own runner command.
    const res = await sh(["tar", "--no-same-owner", "-xzf", tmp, "-C", destDir], { timeoutMs: 60_000 });
    if (res.code !== 0) throw new Error(`tar extract failed (${res.code}): ${res.stderr.trim().slice(0, 200)}`);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function finalizeEvidence(runDir: string, manifest: EvidenceManifest): void {
  mkdirSync(runDir, { recursive: true });
  if (manifest.suite) writeJsonAtomic(join(runDir, "report.json"), manifest.suite);
  writeJsonAtomic(join(runDir, "manifest.json"), manifest);
}

/** Both caps apply: keep at most `keepRuns` newest, and nothing older than
 *  `keepDays`. Evidence is disposable — the manifest lives in factory state. */
export function pruneEvidence(
  stateDir: string,
  slug: string,
  opts: { keepRuns?: number; keepDays?: number; now?: number } = {}
): string[] {
  const root = evidenceRoot(stateDir, slug);
  if (!existsSync(root)) return [];
  const keepRuns = opts.keepRuns ?? envInt("PDF_EVIDENCE_KEEP", 10);
  const keepDays = opts.keepDays ?? envInt("PDF_EVIDENCE_DAYS", 30);
  const now = opts.now ?? Date.now();
  const runs = readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^(verify|acceptance)-/.test(d.name))
    .map((d) => ({ name: d.name, at: statSync(join(root, d.name)).mtimeMs }))
    .sort((a, b) => b.at - a.at);
  const removed: string[] = [];
  for (const [i, run] of runs.entries()) {
    const tooMany = i >= keepRuns;
    const tooOld = now - run.at > keepDays * DAY_MS;
    if (!tooMany && !tooOld) continue;
    try {
      rmSync(join(root, run.name), { recursive: true, force: true });
      removed.push(run.name);
    } catch {
      // a delete failure leaves the dir for the next prune; never fatal
    }
  }
  return removed;
}

// ── publishing (S3-compatible: R2, B2, MinIO, AWS) ─────────────────────────

export interface EvidenceStore {
  prefix: string;
  write(key: string, bytes: Uint8Array, type: string): Promise<void>;
  presign(key: string, ttlSeconds: number): string;
}

function envInt(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function evidenceTtlSeconds(): number {
  // R2 caps presigned GETs at 7 days; a longer value would silently fail.
  return Math.min(Math.max(envInt("EVIDENCE_URL_TTL_SECONDS", 604_800), 60), 604_800);
}

/**
 * A dedicated evidence bucket is the default; the backup bucket is used only
 * with an explicit PDF_EVIDENCE_USE_S3_FALLBACK=1 (mixing evidence into the
 * snapshot bucket is an operator choice, not a surprise).
 */
export function evidenceStoreFromEnv(env: NodeJS.ProcessEnv = process.env): EvidenceStore | null {
  const fallback = env.PDF_EVIDENCE_USE_S3_FALLBACK === "1";
  const pick = (suffix: string) => env[`EVIDENCE_S3_${suffix}`] ?? (fallback ? env[`S3_${suffix}`] : undefined);
  const endpoint = pick("ENDPOINT");
  const bucket = pick("BUCKET");
  const accessKeyId = pick("ACCESS_KEY_ID");
  const secretAccessKey = pick("SECRET_ACCESS_KEY");
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  if (typeof Bun === "undefined" || !(Bun as any).S3Client) return null;
  const region = env.EVIDENCE_S3_REGION ?? (fallback ? env.S3_REGION : undefined) ?? "auto";
  const prefix = (env.EVIDENCE_S3_PREFIX ?? "evidence").replace(/^\/+|\/+$/g, "");
  const s3 = new Bun.S3Client({ endpoint, bucket, accessKeyId, secretAccessKey, region });
  return {
    prefix,
    async write(key, bytes, type) {
      await s3.write(key, bytes, { type });
    },
    presign(key, ttlSeconds) {
      // Bun's S3File.presign is synchronous (signature only, no network).
      return s3.file(key).presign({ expiresIn: ttlSeconds, method: "GET" });
    },
  };
}

/**
 * Upload every collected image and return presigned URLs keyed by the
 * manifest-relative path. Best-effort: per-file failures become notes.
 */
export async function publishEvidence(
  runDir: string,
  manifest: EvidenceManifest,
  opts: { store?: EvidenceStore | null; ttlSeconds?: number } = {}
): Promise<{ urls: Record<string, string>; note?: string }> {
  const store = opts.store === undefined ? evidenceStoreFromEnv() : opts.store;
  if (!store) return { urls: {}, note: "no evidence bucket configured (EVIDENCE_S3_* or PDF_EVIDENCE_USE_S3_FALLBACK=1 with S3_*)" };
  const ttl = opts.ttlSeconds ?? evidenceTtlSeconds();
  const files: { rel: string; kind: string }[] = [
    ...manifest.tour.map((t) => ({ rel: t.path, kind: "screenshot" })),
    ...manifest.artifacts.filter((a) => a.kind === "screenshot" && a.storedPath).map((a) => ({ rel: a.storedPath!, kind: "screenshot" })),
  ];
  const urls: Record<string, string> = {};
  const failures: string[] = [];
  for (const f of files) {
    const rel = safeRelPath(f.rel);
    if (!rel) continue;
    try {
      const bytes = new Uint8Array(readFileSync(join(runDir, rel)));
      const key = `${store.prefix}/${manifest.slug}/${manifest.run}/${rel}`;
      const type = /\.webp$/i.test(rel) ? "image/webp" : /\.jpe?g$/i.test(rel) ? "image/jpeg" : "image/png";
      await store.write(key, bytes, type);
      urls[rel] = store.presign(key, ttl);
    } catch (e) {
      failures.push(`${rel}: ${e instanceof Error ? e.message.slice(0, 120) : e}`);
    }
  }
  const note = failures.length > 0 ? `some images could not be published (${failures.slice(0, 3).join("; ")})` : undefined;
  return { urls, note };
}
