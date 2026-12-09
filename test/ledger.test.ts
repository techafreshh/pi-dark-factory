import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/ledger";

describe("Ledger (claim ledger — the anti-wedge source of truth)", () => {
  test("claim is once-only; re-claim impossible while a row exists", () => {
    const l = new Ledger(":memory:");
    expect(l.claim("acme/app", 5)).toBe(true);
    expect(l.claim("acme/app", 5)).toBe(false);
    expect(l.getIssue("acme/app", 5)?.state).toBe("in_progress");
  });

  test("rows are keyed per repo", () => {
    const l = new Ledger(":memory:");
    l.claim("acme/app", 5);
    expect(l.claim("other/tool", 5)).toBe(true);
    expect(l.listIssues().length).toBe(2);
  });

  test("patching and dropping", () => {
    const l = new Ledger(":memory:");
    l.claim("r", 1);
    l.setIssue("r", 1, { attempts: 2, last_error: "boom", pr: 7, branch: "factory/issue-1" });
    const row = l.getIssue("r", 1)!;
    expect(row.attempts).toBe(2);
    expect(row.last_error).toBe("boom");
    expect(row.pr).toBe(7);
    l.setIssue("r", 1, { state: "blocked" });
    expect(l.getIssue("r", 1)!.state).toBe("blocked");
    l.dropIssue("r", 1);
    expect(l.getIssue("r", 1)).toBeNull();
    expect(l.claim("r", 1)).toBe(true); // unblock → claimable again, fresh
  });

  test("laps and stage runs are recorded", () => {
    const l = new Ledger(":memory:");
    l.claim("r", 3);
    const lapId = l.startLap("r", 3);
    const stageId = l.startStage("r", 3, lapId, "implement", 1, "zai/glm");
    l.endStage(stageId, "ok", { input_tokens: 100, output_tokens: 50 });
    l.endLap(lapId, "merged", "PR #9");
    const lap = l.recentLaps("r", 5)[0];
    expect(lap.outcome).toBe("merged");
    expect(lap.detail).toBe("PR #9");
    const stage = l.recentStages("r", 5)[0];
    expect(stage.exit).toBe("ok");
    expect(stage.input_tokens).toBe(100);
    expect(stage.output_tokens).toBe(50);
  });

  test("stage costs sum per repo and fleet-wide since a cutoff", () => {
    const l = new Ledger(":memory:");
    l.claim("r", 1);
    const lap = l.startLap("r", 1);
    const s1 = l.startStage("r", 1, lap, "implement", 1, "m");
    l.endStage(s1, "ok", { input_tokens: 1, output_tokens: 1, cost: 1.25 });
    l.claim("other", 1);
    const lap2 = l.startLap("other", 1);
    const s2 = l.startStage("other", 1, lap2, "review", 1, "m");
    l.endStage(s2, "ok", { input_tokens: 1, output_tokens: 1, cost: 2.5 });
    const since = new Date(Date.now() - 60_000).toISOString();
    expect(l.sumCost("r", since)).toBeCloseTo(1.25);
    expect(l.sumCostAll(since)).toBeCloseTo(3.75);
    expect(l.sumCost("r", new Date(Date.now() + 60_000).toISOString())).toBe(0);
  });

  test("endDanglingLaps also closes the stage rows a dead lap left open", () => {
    const l = new Ledger(":memory:");
    l.claim("r", 4);
    const lapId = l.startLap("r", 4);
    l.startStage("r", 4, lapId, "implement", 1, "zai/glm");
    expect(l.endDanglingLaps("r", 4, "interrupted", "process died")).toBe(1);
    const stage = l.recentStages("r", 5)[0];
    expect(stage.ended_at).not.toBeNull();
    expect(stage.exit).toBe("interrupted");
    expect(stage.error).toBe("process died");
  });

  test("endStage records the fallback chain's trail", () => {
    const l = new Ledger(":memory:");
    const lapId = l.startLap("r", 5);
    const id = l.startStage("r", 5, lapId, "plan", 1, "a/b");
    l.endStage(id, "ok", null, null, JSON.stringify([{ model: "a/b", outcome: "provider_error" }, { model: "c/d", outcome: "ok" }]));
    expect(JSON.parse(l.recentStages("r", 1)[0].tried!)[1].model).toBe("c/d");
  });

  test("a write waits for another process's write lock instead of failing with 'database is locked'", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdfledger-"));
    const path = join(dir, "factory.db");
    try {
      const l = new Ledger(path);
      // a second process holds the write lock for 800 ms, as a neighbor
      // repo's tick process does while it records a stage
      const holder = Bun.spawn(
        [
          process.execPath,
          "-e",
          `const { Database } = require("bun:sqlite"); const db = new Database(${JSON.stringify(path)});` +
            `db.exec("BEGIN IMMEDIATE"); console.log("locked"); Bun.sleepSync(800); db.exec("COMMIT");`,
        ],
        { stdout: "pipe" }
      );
      const dec = new TextDecoder();
      let seen = "";
      for await (const chunk of holder.stdout) {
        seen += dec.decode(chunk);
        if (seen.includes("locked")) break;
      }
      const t0 = Date.now();
      expect(l.claim("acme/app", 1)).toBe(true); // blocks until the holder commits
      expect(Date.now() - t0).toBeGreaterThanOrEqual(300);
      expect(await holder.exited).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);
});
