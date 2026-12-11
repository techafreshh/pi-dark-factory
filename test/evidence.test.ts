import { afterEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectArtifacts,
  evidenceDir,
  evidenceRoot,
  evidenceStoreFromEnv,
  evidenceTtlSeconds,
  extractTarBytes,
  finalizeEvidence,
  newEvidenceRun,
  pruneEvidence,
  publishEvidence,
  safeRelPath,
  sha256,
  type EvidenceArtifact,
  type EvidenceManifest,
  type EvidenceStore,
} from "../src/evidence";

let dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "pdfevidence-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

const png = () => Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

function artifact(over: Partial<EvidenceArtifact> = {}): EvidenceArtifact {
  return { kind: "screenshot", path: "app-opens/attempt-1/screenshots/001-failure.png", testId: "tests/app.e2e.ts::opens", status: "failed", ...over };
}

function manifest(over: Partial<EvidenceManifest> = {}): EvidenceManifest {
  return {
    schema: 1,
    slug: "toy",
    run: "verify-1-1-2026-12-11T00-00-00-000Z",
    kind: "verify",
    issue: 1,
    attempt: 1,
    at: "2026-12-11T00:00:00.000Z",
    suite: null,
    artifacts: [],
    tour: [],
    notes: [],
    ...over,
  };
}

describe("safeRelPath (runner paths are untrusted)", () => {
  test("accepts relative paths, rejects traversal and absolute paths", () => {
    expect(safeRelPath("./a/b.png")).toBe("a/b.png");
    expect(safeRelPath("a\\b.png")).toBe("a/b.png");
    expect(safeRelPath("../etc/passwd")).toBeNull();
    expect(safeRelPath("a/../../b.png")).toBeNull();
    expect(safeRelPath("/abs.png")).toBeNull();
    expect(safeRelPath("")).toBeNull();
  });
});

describe("collectArtifacts (screenshots out of .e2e)", () => {
  test("copies a reported screenshot into artifacts/ and records size + hash", () => {
    const src = tmp();
    mkdirSync(join(src, "app-opens", "attempt-1", "screenshots"), { recursive: true });
    writeFileSync(join(src, "app-opens", "attempt-1", "screenshots", "001-failure.png"), png());
    const runDir = join(tmp(), "run");
    const r = collectArtifacts({ sourceRoot: src, artifacts: [artifact()], runDir });
    expect(r.skipped).toEqual([]);
    expect(r.artifacts.length).toBe(1);
    expect(r.artifacts[0].storedPath).toBe("artifacts/001-001-failure.png");
    expect(existsSync(join(runDir, r.artifacts[0].storedPath!))).toBe(true);
    expect(r.artifacts[0].size).toBe(png().length);
  });

  test("skips unsafe paths, missing files and oversized artifacts without throwing", () => {
    const src = tmp();
    const runDir = join(tmp(), "run");
    const r = collectArtifacts({
      sourceRoot: src,
      artifacts: [artifact({ path: "../escape.png" }), artifact({ path: "missing.png" })],
      runDir,
    });
    expect(r.artifacts).toEqual([]);
    expect(r.skipped.join("\n")).toContain("unsafe artifact path");
    expect(r.skipped.join("\n")).toContain("missing artifact");

    mkdirSync(join(src, "a"), { recursive: true });
    writeFileSync(join(src, "a", "big.png"), png());
    const capped = collectArtifacts({ sourceRoot: src, artifacts: [artifact({ path: "a/big.png" })], runDir, maxBytes: 1 });
    expect(capped.artifacts).toEqual([]);
    expect(capped.skipped.join("\n")).toContain("evidence cap");
  });

  test("ignores video/trace by default and honours includeKinds", () => {
    const src = tmp();
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "clip.webm"), "video");
    const runDir = join(tmp(), "run");
    const skipped = collectArtifacts({ sourceRoot: src, artifacts: [artifact({ kind: "video", path: "clip.webm" })], runDir });
    expect(skipped.artifacts).toEqual([]);
    const included = collectArtifacts({ sourceRoot: src, artifacts: [artifact({ kind: "video", path: "clip.webm" })], runDir, includeKinds: ["video"] });
    expect(included.artifacts.length).toBe(1);
  });

  test("a symlink is refused — the evidence pipeline never follows it", () => {
    const src = tmp();
    const secret = join(tmp(), "secret.env");
    writeFileSync(secret, "SECRET=1");
    mkdirSync(join(src, "a"), { recursive: true });
    symlinkSync(secret, join(src, "a", "shot.png"));
    const runDir = join(tmp(), "run");
    const r = collectArtifacts({ sourceRoot: src, artifacts: [artifact({ path: "a/shot.png" })], runDir });
    expect(r.artifacts).toEqual([]);
    expect(r.skipped.join("\n")).toContain("symlink");
    expect(existsSync(join(runDir, "artifacts", "001-shot.png"))).toBe(false);
  });

  test("a non-image named .png is rejected on magic bytes", () => {
    const src = tmp();
    mkdirSync(join(src, "a"), { recursive: true });
    writeFileSync(join(src, "a", "fake.png"), "not an image at all");
    const runDir = join(tmp(), "run");
    const r = collectArtifacts({ sourceRoot: src, artifacts: [artifact({ path: "a/fake.png" })], runDir });
    expect(r.artifacts).toEqual([]);
    expect(r.skipped.join("\n")).toContain("not a PNG/JPEG/WebP image");
  });
});

describe("extractTarBytes (the box's artifact archive)", () => {
  test("unpacks a tar.gz onto the host", async () => {
    const src = tmp();
    mkdirSync(join(src, "tour"), { recursive: true });
    writeFileSync(join(src, "tour", "01-home.png"), png());
    const tgz = join(tmp(), "a.tgz");
    execSync(`tar czf ${JSON.stringify(tgz)} -C ${JSON.stringify(src)} .`);
    const dest = join(tmp(), "dest");
    await extractTarBytes(new Uint8Array(readFileSync(tgz)), dest);
    expect(existsSync(join(dest, "tour", "01-home.png"))).toBe(true);
    expect(sha256(readFileSync(join(dest, "tour", "01-home.png")))).toBe(sha256(png()));
  });

  test("a corrupt archive throws (the caller receipts it)", async () => {
    await expect(extractTarBytes(new Uint8Array([1, 2, 3]), join(tmp(), "x"))).rejects.toThrow();
  });

  test("a tar with a symlink member is refused before extraction", async () => {
    const src = tmp();
    symlinkSync("/etc/passwd", join(src, "link.png"));
    const tgz = join(tmp(), "link.tgz");
    execSync(`tar czf ${JSON.stringify(tgz)} -C ${JSON.stringify(src)} link.png`);
    const dest = join(tmp(), "dest");
    await expect(extractTarBytes(new Uint8Array(readFileSync(tgz)), dest)).rejects.toThrow(/non-regular member/);
    expect(existsSync(join(dest, "link.png"))).toBe(false);
  });
});

describe("finalizeEvidence + run ids", () => {
  test("writes manifest.json and report.json atomically", () => {
    const runDir = join(tmp(), "run");
    const m = manifest({ suite: { status: "passed", passed: 1, failed: 0, flaky: 0, skipped: 0, tests: [], failures: [], artifacts: [] } });
    finalizeEvidence(runDir, m);
    expect(JSON.parse(readFileSync(join(runDir, "manifest.json"), "utf8")).run).toBe(m.run);
    expect(JSON.parse(readFileSync(join(runDir, "report.json"), "utf8")).status).toBe("passed");
  });

  test("verify runs sort by lap/attempt and acceptance runs carry the prefix", () => {
    expect(newEvidenceRun("verify", { lap: 3, attempt: 2 })).toStartWith("verify-3-2-");
    expect(newEvidenceRun("acceptance")).toStartWith("acceptance-");
    expect(evidenceDir("/s", "toy", "r")).toBe(join("/s", "repos", "toy", "evidence", "r"));
  });
});

describe("pruneEvidence (both caps apply)", () => {
  test("keeps the newest N and drops anything older than the day window", () => {
    const state = tmp();
    const root = evidenceRoot(state, "toy");
    mkdirSync(root, { recursive: true });
    const now = Date.now();
    const names = ["verify-1-1-a", "verify-1-2-b", "verify-1-3-c", "acceptance-d"];
    names.forEach((n, i) => {
      const p = join(root, n);
      mkdirSync(p);
      const at = (now - i * 86_400_000) / 1000;
      utimesSync(p, at, at);
    });
    // newest 3 kept by count, but nothing older than 1.5 days either
    const removed = pruneEvidence(state, "toy", { keepRuns: 3, keepDays: 1.5, now });
    expect(removed).toContain("verify-1-3-c");
    expect(removed).toContain("acceptance-d");
    expect(existsSync(join(root, "verify-1-1-a"))).toBe(true);
    expect(existsSync(join(root, "verify-1-2-b"))).toBe(true);
  });
});

describe("publishEvidence (S3-compatible store, best effort)", () => {
  test("uploads tour + failure screenshots and presigns each path", async () => {
    const runDir = tmp();
    mkdirSync(join(runDir, "tour"), { recursive: true });
    writeFileSync(join(runDir, "tour", "01-home.png"), png());
    mkdirSync(join(runDir, "artifacts"), { recursive: true });
    writeFileSync(join(runDir, "artifacts", "001-failure.png"), png());
    const writes: { key: string; bytes: number }[] = [];
    const store: EvidenceStore = {
      prefix: "evidence",
      async write(key, bytes) {
        writes.push({ key, bytes: bytes.length });
      },
      presign: (key, ttl) => `https://cdn.example/${key}?ttl=${ttl}`,
    };
    const m = manifest({
      tour: [{ route: "/", name: "home", path: "tour/01-home.png", viewport: "desktop" }],
      artifacts: [artifact({ storedPath: "artifacts/001-failure.png" })],
    });
    const r = await publishEvidence(runDir, m, { store, ttlSeconds: 3600 });
    expect(Object.keys(r.urls).sort()).toEqual(["artifacts/001-failure.png", "tour/01-home.png"]);
    expect(r.urls["tour/01-home.png"]).toContain("evidence/toy/verify-1-1-2026-12-11T00-00-00-000Z/tour/01-home.png");
    expect(writes.length).toBe(2);
    expect(r.note).toBeUndefined();
  });

  test("no store → no URLs and a clear note (never throws)", async () => {
    const runDir = tmp();
    mkdirSync(join(runDir, "tour"), { recursive: true });
    writeFileSync(join(runDir, "tour", "01-home.png"), png());
    const r = await publishEvidence(runDir, manifest({ tour: [{ route: "/", name: "home", path: "tour/01-home.png", viewport: "desktop" }] }), { store: null });
    expect(r.urls).toEqual({});
    expect(r.note).toContain("no evidence bucket configured");
  });

  test("a failing upload is a note, not an exception", async () => {
    const runDir = tmp();
    mkdirSync(join(runDir, "tour"), { recursive: true });
    writeFileSync(join(runDir, "tour", "01-home.png"), png());
    const store: EvidenceStore = {
      prefix: "evidence",
      async write() {
        throw new Error("403 denied");
      },
      presign: () => "https://cdn.example/x",
    };
    const r = await publishEvidence(runDir, manifest({ tour: [{ route: "/", name: "home", path: "tour/01-home.png", viewport: "desktop" }] }), { store });
    expect(r.urls).toEqual({});
    expect(r.note).toContain("could not be published");
  });

  test("a non-image file is never uploaded", async () => {
    const runDir = tmp();
    mkdirSync(join(runDir, "tour"), { recursive: true });
    writeFileSync(join(runDir, "tour", "01-home.png"), "not an image");
    const writes: string[] = [];
    const store: EvidenceStore = {
      prefix: "evidence",
      async write(key) {
        writes.push(key);
      },
      presign: () => "https://cdn.example/x",
    };
    const r = await publishEvidence(runDir, manifest({ tour: [{ route: "/", name: "home", path: "tour/01-home.png", viewport: "desktop" }] }), { store });
    expect(writes).toEqual([]);
    expect(r.urls).toEqual({});
    expect(r.note).toContain("not a PNG/JPEG/WebP image");
  });

  test("a hung upload is bounded by the deadline", async () => {
    const runDir = tmp();
    mkdirSync(join(runDir, "tour"), { recursive: true });
    writeFileSync(join(runDir, "tour", "01-home.png"), png());
    const store: EvidenceStore = {
      prefix: "evidence",
      write: () => new Promise<void>(() => {}),
      presign: () => "https://cdn.example/x",
    };
    const started = Date.now();
    const r = await publishEvidence(runDir, manifest({ tour: [{ route: "/", name: "home", path: "tour/01-home.png", viewport: "desktop" }] }), {
      store,
      deadlineMs: 50,
      perFileMs: 20,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(r.urls).toEqual({});
    expect(r.note).toContain("timed out");
  });
});

describe("evidence store env", () => {
  const keys = ["EVIDENCE_S3_ENDPOINT", "EVIDENCE_S3_BUCKET", "EVIDENCE_S3_ACCESS_KEY_ID", "EVIDENCE_S3_SECRET_ACCESS_KEY", "EVIDENCE_S3_REGION", "EVIDENCE_S3_PREFIX", "PDF_EVIDENCE_USE_S3_FALLBACK", "S3_ENDPOINT", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "EVIDENCE_URL_TTL_SECONDS"];
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) saved[k] = process.env[k];
  const restore = () => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };

  test("dedicated EVIDENCE_S3_* wins; backup S3_* needs the explicit fallback flag", () => {
    try {
      for (const k of keys) delete process.env[k];
      expect(evidenceStoreFromEnv()).toBeNull();
      process.env.EVIDENCE_S3_ENDPOINT = "https://example.r2.cloudflarestorage.com";
      process.env.EVIDENCE_S3_BUCKET = "pdf-evidence";
      process.env.EVIDENCE_S3_ACCESS_KEY_ID = "id";
      process.env.EVIDENCE_S3_SECRET_ACCESS_KEY = "secret";
      process.env.EVIDENCE_S3_PREFIX = "/shots/";
      const s = evidenceStoreFromEnv();
      expect(s).not.toBeNull();
      expect(s!.prefix).toBe("shots");

      for (const k of keys) delete process.env[k];
      process.env.S3_ENDPOINT = "https://minio.example";
      process.env.S3_BUCKET = "backups";
      process.env.S3_ACCESS_KEY_ID = "id";
      process.env.S3_SECRET_ACCESS_KEY = "secret";
      expect(evidenceStoreFromEnv()).toBeNull(); // no surprise cross-bucket upload
      process.env.PDF_EVIDENCE_USE_S3_FALLBACK = "1";
      expect(evidenceStoreFromEnv()).not.toBeNull();
    } finally {
      restore();
    }
  });

  test("the URL TTL is clamped to R2's 7-day ceiling", () => {
    try {
      process.env.EVIDENCE_URL_TTL_SECONDS = "999999999";
      expect(evidenceTtlSeconds()).toBe(604_800);
      process.env.EVIDENCE_URL_TTL_SECONDS = "5";
      expect(evidenceTtlSeconds()).toBe(60);
    } finally {
      restore();
    }
  });
});
