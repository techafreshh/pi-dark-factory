import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoReviveBlocked, bumpInputsEpoch, failureSignature } from "../src/tick";
import type { RepoConfig } from "../src/types";

interface Row {
  issue_number: number;
  state: string;
  attempts: number;
  last_error: string | null;
}

function fakeLedger(rows: Row[]) {
  const patches: { repo: string; n: number; patch: any }[] = [];
  return {
    rows,
    patches,
    listIssues(_repo: string) {
      return rows as any;
    },
    setIssue(repo: string, n: number, patch: any) {
      patches.push({ repo, n, patch });
      const r = rows.find((x) => x.issue_number === n);
      if (r) Object.assign(r, patch);
    },
  };
}

const cfg: RepoConfig = {
  repo: "acme/app",
  slug: "app",
  default_branch: "main",
  attempts: 3,
  merge: { method: "squash", required_checks: [], ci_grace_seconds: 600, delete_branch: true },
  models: { default: { provider: "x", model: "y" } },
  timeouts: { stage_minutes: 30, checks_minutes: 30, readiness_seconds: 10, probe_ms: 1000 },
  scenario: { ports: [] },
  skip_labels: [],
  env: { mode: "host" },
  pi: { binary: "pi", tools: [], plan_tools: [], extra_args: [] },
} as any;

const blocked = (last_error: string): Row => ({
  issue_number: 1,
  state: "blocked",
  attempts: 3,
  last_error,
});

const e402 = (requestId: string) =>
  `plan stage failed: machine model produced no final text: 402: {"message":"Insufficient Balance (request_id": "${requestId}","type":"insufficient_balance_error","param":null,"code":"invalid_request_error"}`;

describe("failureSignature (stagnation compares the failure class, not its envelope)", () => {
  test("per-request ids, bare UUIDs and timestamps do not change the signature", () => {
    const a = failureSignature(e402("08e0673b-725e-4955-bc5b-02780a698187"));
    const b = failureSignature(e402("74f72ab6-a2b9-4d7e-8e1f-ba909c9902b5"));
    expect(a).toBe(b);
    expect(a).toContain("402");
    expect(a).not.toContain("08e0673b");
    const box = failureSignature("instabox 429 on /v1/machines: req_daucmcamcvyyq2n3cn6jj7w2vm at 2026-11-04T16:00:57.017Z");
    expect(box).not.toContain("req_dauc");
    expect(box).not.toContain("2026-11-04T16:00:57");
    // offset timestamps must normalize fully, not leave their offset behind
    const offset = failureSignature("wrapped at 2026-11-04T16:00:57+00:00");
    expect(offset).not.toContain("+00:00");
    expect(offset).not.toContain("2026-11-04T16:00:57");
    // other known volatile ids: OpenAI completion ids and trace ids
    expect(failureSignature("trace_id=abc123 chatcmpl-XYZ")).toBe(failureSignature("trace_id=def456 chatcmpl-ABC"));
  });

  test("different failure classes keep different signatures", () => {
    expect(failureSignature(e402("a15e3095-07ca-48c8-887c-d5ed64b1d602"))).not.toBe(
      failureSignature(
        `plan stage failed: machine model produced no final text: 401: {"message":"Authentication Fails, Your api key: ****543a is invalid (request_id": "2d94f6f6-2093-4dbb-8947-6f727841eace","type":"authentication_error"}`
      )
    );
  });
});

describe("autoReviveBlocked (bounded self-heal of exhausted laps)", () => {
  test("a fresh blocker revives: row back to open lane, receipts explain", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdfrev-"));
    const led = fakeLedger([blocked("review rejected: findings A")]);
    await autoReviveBlocked(cfg, dir, led as any);
    expect(led.patches).toEqual([{ repo: "acme/app", n: 1, patch: { state: "in_progress", attempts: 0 } }]);
    expect(led.rows[0].state).toBe("in_progress");
  });

  test("a revive retires the plan that failed (kept as superseded) but keeps the findings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdfrev-"));
    const idir = join(dir, "repos", "app", "issues", "1");
    mkdirSync(idir, { recursive: true });
    writeFileSync(join(idir, "plan.md"), "the plan that spent 3 attempts");
    writeFileSync(join(idir, "findings.md"), "[HIGH] the reason it failed");
    await autoReviveBlocked(cfg, dir, fakeLedger([blocked("review rejected: findings A")]) as any);
    expect(existsSync(join(idir, "plan.md"))).toBe(false); // the next lap re-plans
    expect(readdirSync(idir).some((f) => f.startsWith("plan.superseded-"))).toBe(true);
    expect(existsSync(join(idir, "findings.md"))).toBe(true); // and repairs from these
  });

  test("identical failure signature twice in a row → third round refuses (stagnation)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdfrev-"));
    const led = fakeLedger([blocked("implement stage failed: model produced no final text: Connection error.")]);
    await autoReviveBlocked(cfg, dir, led as any); // revive 1
    led.rows[0] = blocked("implement stage failed: model produced no final text: Connection error.");
    await autoReviveBlocked(cfg, dir, led as any); // revive 2 (signature repeats once)
    led.rows[0] = blocked("implement stage failed: model produced no final text: Connection error.");
    await autoReviveBlocked(cfg, dir, led as any); // stagnation → refuse
    const revives = led.patches.filter((p: any) => p.patch?.state === "in_progress").length;
    expect(revives).toBe(2);
    expect(led.rows[0].state).toBe("blocked");
  });

  test("a provider error whose request id changes every round still trips stagnation", async () => {
    // kvstore #19 / mdrender #11 (Nov 2026): every 402 carried a fresh
    // request_id, so the old signature never repeated and the fuse never fired
    const dir = mkdtempSync(join(tmpdir(), "pdfrevrid-"));
    const ids = [
      "08e0673b-725e-4955-bc5b-02780a698187",
      "74f72ab6-a2b9-4d7e-8e1f-ba909c9902b5",
      "a15e3095-07ca-48c8-887c-d5ed64b1d602",
    ];
    const led = fakeLedger([blocked(e402(ids[0]))]);
    await autoReviveBlocked(cfg, dir, led as any); // revive 1
    led.rows[0] = blocked(e402(ids[1]));
    await autoReviveBlocked(cfg, dir, led as any); // revive 2 (signature repeats)
    led.rows[0] = blocked(e402(ids[2]));
    await autoReviveBlocked(cfg, dir, led as any); // stagnation → refuse
    const revives = led.patches.filter((p: any) => p.patch?.state === "in_progress").length;
    expect(revives).toBe(2);
    expect(led.rows[0].state).toBe("blocked");
  });

  test("stale pre-normalization revives.json signatures are discarded once (sig version)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdfrevver-"));
    const rdir = join(dir, "repos", "app");
    mkdirSync(rdir, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    writeFileSync(
      join(rdir, "revives.json"),
      JSON.stringify({ day, counts: { "1": 0 }, sigs: { "1": ["old raw sig A", "old raw sig B"] } })
    );
    const err = e402("08e0673b-725e-4955-bc5b-02780a698187");
    const led = fakeLedger([blocked(err)]);
    await autoReviveBlocked(cfg, dir, led as any); // stale history discarded → revive 1
    const state = JSON.parse(readFileSync(join(rdir, "revives.json"), "utf8"));
    expect(state.sig_version).toBe(2);
    expect(state.sigs["1"]).toEqual([failureSignature(err)]);
    led.rows[0] = blocked(err);
    await autoReviveBlocked(cfg, dir, led as any); // revive 2
    led.rows[0] = blocked(err);
    await autoReviveBlocked(cfg, dir, led as any); // stagnation
    const revives = led.patches.filter((p: any) => p.patch?.state === "in_progress").length;
    expect(revives).toBe(2);
    expect(led.rows[0].state).toBe("blocked");
  });

  test("evolving failure signatures keep reviving until the daily cap, then refuse", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdfrev-"));
    const led = fakeLedger([blocked("gate A")]);
    for (let i = 0; i < 5; i++) {
      led.rows[0] = blocked(`gate finds ${i}`); // every round fails differently
      await autoReviveBlocked(cfg, dir, led as any);
    }
    const revives = led.patches.filter((p: any) => p.patch?.state === "in_progress").length;
    expect(revives).toBe(3); // AUTO_REVIVE_DAILY_CAP
    expect(led.rows[0].state).toBe("blocked");
  });

  test("inputs-epoch: a scenario/config write resets the fuses — the world changed (P0-7)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdfrev-"));
    const led = fakeLedger([blocked("holdout probe demands 404 for POST /api/rooms")]);
    for (let i = 0; i < 4; i++) {
      led.rows[0] = blocked(`gate finds ${i}`);
      await autoReviveBlocked(cfg, dir, led as any);
    }
    // cap spent — tic-tac-toe #11 2026-10-25 sat here refusing identically
    let revives = led.patches.filter((p: any) => p.patch?.state === "in_progress").length;
    expect(revives).toBe(3);
    expect(led.rows[0].state).toBe("blocked");
    // the operator fixes the scenario → epoch bump → fresh budget + clean
    // stagnation history: the past no longer predicts the changed world
    bumpInputsEpoch(dir, "app");
    led.rows[0] = blocked("holdout probe demands 404 for POST /api/rooms");
    await autoReviveBlocked(cfg, dir, led as any);
    revives = led.patches.filter((p: any) => p.patch?.state === "in_progress").length;
    expect(revives).toBe(4);
    expect(led.rows[0].state).toBe("in_progress");
  });
});

describe("stuck failure summary (fail loudly, once per day)", () => {
  const fakeGh = () => {
    const comments: { issue: number; body: string }[] = [];
    return { comments, issueComment: async (issue: number, body: string) => { comments.push({ issue, body }); } };
  };

  test("stagnation refusal posts the evidence bundle to the issue; once per day only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdfrevsum-"));
    const led = fakeLedger([blocked("server never became ready — In-box socket state: LISTEN 6 5")]);
    const gh = fakeGh();
    const sig = "server never became ready — In-box socket state: LISTEN 6 5";
    // rounds 1+2 revive (distinct signatures); round 3 revives again and
    // records the repeat; round 4 is the stagnation refusal → LOUD summary
    await autoReviveBlocked(cfg, dir, led as any, gh as any);
    led.rows[0] = blocked(`${sig} v2`);
    await autoReviveBlocked(cfg, dir, led as any, gh as any);
    led.rows[0] = blocked(`${sig} v2`);
    await autoReviveBlocked(cfg, dir, led as any, gh as any);
    led.rows[0] = blocked(`${sig} v2`); // the round-3 revive flipped it in_progress — block it again
    await autoReviveBlocked(cfg, dir, led as any, gh as any); // refusal + summary
    expect(gh.comments.length).toBe(1);
    const body = gh.comments[0].body;
    expect(body).toContain("FAILURE SUMMARY");
    expect(body).toContain("Latest full verdict");
    expect(body).toContain("LISTEN 6 5"); // the evidence rides the comment
    expect(body).toContain("scenario <slug> runtime"); // verifier-owned hint fires
    // a later tick the same day refuses again but does NOT re-post
    await autoReviveBlocked(cfg, dir, led as any, gh as any);
    expect(gh.comments.length).toBe(1);
  });

  test("daily-cap refusal posts the summary too", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdfrevsum2-"));
    const led = fakeLedger([blocked("gate A")]);
    const gh = fakeGh();
    for (let i = 0; i < 4; i++) {
      led.rows[0] = blocked(`gate finds ${i}`); // every round fails differently
      await autoReviveBlocked(cfg, dir, led as any, gh as any);
    }
    expect(led.rows[0].state).toBe("blocked");
    expect(gh.comments.length).toBe(1); // cap refusal → summary, once
    expect(gh.comments[0].body).toContain("daily cap");
  });
});
