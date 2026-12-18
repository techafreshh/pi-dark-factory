import { describe, test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, statSync, chmodSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { STAGE_CONDENSE_JS, STAGE_SUMMARY_MAX_BYTES, STAGE_TRANSCRIPT_MAX_BYTES, STAGE_SUMMARY_PREFIX, parseStageSummary } from "../src/stage-stream";
import { outcomeFromRun, STAGE_DRIVER } from "../src/machine";
import { stageScriptFor } from "../src/machine-boxd";
import { parseEventStream } from "../src/pievents";
import { SH_STDOUT_CAP } from "../src/sh";

const SPEC = { provider: "acme", model: "m1" } as any;

/** Run the in-box condenser script with the test runner's own runtime
 *  (STAGE_DRIVER uses node in-box; the script is plain CommonJS over node
 *  builtins, and the driver's node path has its own e2e test below). Returns
 *  the summary + compact transcript. */
function runCondense(rawJsonl: string) {
  const dir = mkdtempSync(join(tmpdir(), "pdf-condense-"));
  const script = join(dir, "condense.cjs");
  const raw = join(dir, "pi.jsonl");
  const compact = join(dir, "compact.jsonl");
  const summary = join(dir, "summary.json");
  writeFileSync(script, STAGE_CONDENSE_JS);
  writeFileSync(raw, rawJsonl);
  const r = spawnSync(process.execPath, [script, raw, compact, summary], { encoding: "utf8" });
  expect(r.status).toBe(0);
  const summaryText = readFileSync(summary, "utf8");
  const compactText = readFileSync(compact, "utf8");
  return { summary: JSON.parse(summaryText), summaryJson: summaryText, compact: compactText, compactBytes: statSync(compact).size };
}

function hugeValidStream() {
  const big = "d".repeat(600_000);
  const thinking = "t".repeat(300_000);
  const events: any[] = [
    { type: "session", version: 3, id: "s1", timestamp: "2026-12-17T00:00:00.000Z", cwd: "/home/agent/workspace/repo" },
    { type: "agent_start" },
    { type: "turn_start" },
    { type: "message_start", message: { role: "system", content: [{ type: "text", text: big }] } },
    { type: "message_start", message: { role: "user", content: [{ type: "text", text: big }] } },
    { type: "message_update", usage: { input: 0, output: 0, cost: { total: 0 } }, assistantMessageEvent: { type: "thinking_delta", delta: big } },
  ];
  for (let i = 0; i < 8; i++) {
    events.push(
      { type: "message_update", usage: { input: 0, output: 0 }, assistantMessageEvent: { type: "thinking_delta", delta: big } },
      { type: "tool_execution_start", toolCallId: `c${i}`, toolName: "bash", args: { command: "echo " + big.slice(0, 4000) } },
      { type: "tool_execution_end", toolCallId: `c${i}`, toolName: "bash", result: { content: [{ type: "text", text: big }] }, isError: false, durationMs: 5 },
      {
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "thinking", thinking },
            { type: "text", text: `step ${i}` },
            { type: "toolCall", id: `c${i}`, name: "bash", arguments: { command: big } },
          ],
          usage: { input: 1000, output: 100, cacheRead: 500, cacheWrite: 0, reasoning: 50, cost: { total: 0.01 } },
        },
      },
      {
        type: "message_end",
        message: {
          role: "toolResult",
          toolCallId: `c${i}`,
          content: [{ type: "text", text: big }],
          usage: { input: 0, output: 0 },
        },
      },
      {
        type: "turn_end",
        message: { role: "assistant", content: [{ type: "thinking", thinking }, { type: "text", text: `step ${i}` }], usage: { input: 1000, output: 100 } },
        toolResults: [{ role: "toolResult", content: [{ type: "text", text: big }] }],
      }
    );
  }
  events.push(
    {
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "FINAL ANSWER: all work is complete." }],
        usage: { input: 2000, output: 300, cacheRead: 100, cost: { total: 0.02 } },
      },
    },
    { type: "turn_end", message: { role: "assistant", usage: { input: 2000, output: 300 } } },
    { type: "agent_end", messages: [{ role: "system", content: [{ type: "text", text: big }] }, { role: "assistant", content: [{ type: "text", text: "FINAL ANSWER: all work is complete." }] }], willRetry: false },
    { type: "agent_settled", aborted: false }
  );
  return events.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

describe("stage stream condensation", () => {
  test("every machine lane gets the in-box condenser", () => {
    // instabox + docker-cloud send STAGE_DRIVER directly; boxd/daytona/e2b/
    // instavm send stageScriptFor() (same driver with the ssh read lines swapped)
    for (const script of [STAGE_DRIVER, stageScriptFor()]) {
      expect(script).toContain("condense.cjs");
      expect(script).toContain("PDF_CONDENSE_JS");
      expect(script).toContain(STAGE_SUMMARY_PREFIX.trim());
      expect(script).toContain('node "$D/condense.cjs"');
    }
  });

  test("condensed output is bounded and summary exactly matches parseEventStream", () => {
    const raw = hugeValidStream();
    expect(Buffer.byteLength(raw)).toBeGreaterThan(4_000_000); // would have hit the old cap
    const { summary, summaryJson, compact, compactBytes } = runCondense(raw);
    const parsed = parseEventStream(raw.split("\n"));
    expect(summary).toEqual(parsed);
    expect(summary.assistantText).toBe("FINAL ANSWER: all work is complete.");
    expect(summary.usage).toEqual(parsed.usage);
    expect(compactBytes).toBeLessThanOrEqual(STAGE_TRANSCRIPT_MAX_BYTES);
    expect(Buffer.byteLength(summaryJson) + compactBytes).toBeLessThan(SH_STDOUT_CAP);
    // final assistant message survives the compact transcript; delta spam does not
    expect(compact).toContain("FINAL ANSWER: all work is complete.");
    expect(compact).not.toContain(bigOf("d"));
    expect(compact).not.toContain("thinking_delta");
    expect(compact.length).toBeLessThan(raw.length / 3);
  });

  test("outcome survives a 4 MB head-preserving capture cap", () => {
    const raw = hugeValidStream();
    const { summaryJson, compact } = runCondense(raw);
    const stream = `PDFRC=0\n${STAGE_SUMMARY_PREFIX}${summaryJson}\n${compact}`;
    expect(Buffer.byteLength(stream)).toBeLessThan(4_000_000);
    // even if a transport clips the transcript tail, the summary at the head wins
    const clipped = Buffer.from(stream, "utf8").subarray(0, 4_000_000).toString("utf8");
    const { outcome, raw: saved } = outcomeFromRun({ code: 0, stdout: clipped, stderr: "", timedOut: false }, SPEC);
    expect(outcome.kind).toBe("ok");
    if (outcome.kind === "ok") {
      expect(outcome.text).toContain("FINAL ANSWER");
      expect(outcome.usage?.input_tokens).toBeGreaterThan(0);
      expect(outcome.usage?.output_tokens).toBeGreaterThan(0);
      expect(outcome.usage?.cost).toBeCloseTo(0.1, 6);
    }
    expect(saved).not.toContain(STAGE_SUMMARY_PREFIX);
  });

  test("a pathological transcript trims old events but keeps the outcome", () => {
    const bigText = "x".repeat(150_000);
    const events: any[] = [{ type: "session", version: 3 }];
    for (let i = 0; i < 12; i++) {
      events.push(
        {
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "toolUse",
            content: [{ type: "text", text: bigText }],
            usage: { input: 10, output: 1 },
          },
        },
        { type: "tool_execution_start", toolCallId: `c${i}`, toolName: "bash", args: { command: "echo hi" } },
        { type: "tool_execution_end", toolCallId: `c${i}`, toolName: "bash", result: { content: [{ type: "text", text: bigText }] }, isError: false },
        { type: "turn_end", message: { role: "assistant", usage: { input: 10, output: 1 } } }
      );
    }
    events.push(
      {
        type: "message_end",
        message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "FINAL AFTER TRIM" }], usage: { input: 10, output: 1 } },
      },
      { type: "agent_end", messages: [], willRetry: false }
    );
    const raw = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
    const { summary, summaryJson, compact, compactBytes } = runCondense(raw);
    const parsed = parseEventStream(raw.split("\n"));
    expect(summary).toEqual(parsed);
    expect(summary.assistantText).toBe("FINAL AFTER TRIM");
    expect(compactBytes).toBeLessThanOrEqual(STAGE_TRANSCRIPT_MAX_BYTES);
    expect(compact).toContain("transcript_truncated");
    expect(compact).toContain("FINAL AFTER TRIM");
    expect(Buffer.byteLength(summaryJson) + compactBytes).toBeLessThan(SH_STDOUT_CAP);
  });

  test("summary alone is enough when the transcript is clipped to nothing", () => {
    const summaryJson = JSON.stringify({ assistantText: "verdict ok", usage: { input_tokens: 10, output_tokens: 2 }, errorHint: null });
    const stdout = `PDFRC=0\n${STAGE_SUMMARY_PREFIX}${summaryJson}\n{"type":"message_end","message":{"role":"assistant","content":[{"type":"te`;
    const { outcome } = outcomeFromRun({ code: 0, stdout, stderr: "truncated: output exceeded the process run capture limit", timedOut: false }, SPEC);
    expect(outcome).toEqual({ kind: "ok", text: "verdict ok", usage: { input_tokens: 10, output_tokens: 2 } });
  });

  test("error stream keeps errorHint and billing/reporting classification", () => {
    const raw =
      [
        JSON.stringify({ type: "session", version: 3 }),
        JSON.stringify({
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "error",
            errorMessage: '402: {"message":"Insufficient Balance"}',
            content: [],
            usage: { input: 50, output: 0 },
          },
        }),
        JSON.stringify({ type: "agent_end", messages: [], willRetry: false }),
      ].join("\n") + "\n";
    const { summary, summaryJson, compact } = runCondense(raw);
    expect(summary.assistantText).toBeNull();
    expect(summary.errorHint).toContain("402");
    const { outcome } = outcomeFromRun(
      { code: 0, stdout: `PDFRC=0\n${STAGE_SUMMARY_PREFIX}${summaryJson}\n${compact}`, stderr: "", timedOut: false },
      SPEC
    );
    expect(outcome.kind).toBe("provider_error");
    if (outcome.kind === "provider_error") expect(outcome.error).toContain("402");
  });

  test("a valid but empty summary also falls back to the transcript", () => {
    // a condenser bug that emits {assistantText:null,usage:null,errorHint:null}
    // must not turn real transcript content into an empty outcome
    const emptySummary = JSON.stringify({ assistantText: null, usage: null, errorHint: null });
    const stdout =
      `PDFRC=0\n${STAGE_SUMMARY_PREFIX}${emptySummary}\n` +
      JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "transcript still wins" }] } }) +
      "\n";
    const { outcome } = outcomeFromRun({ code: 0, stdout, stderr: "", timedOut: false }, SPEC);
    expect(outcome.kind).toBe("ok");
    if (outcome.kind === "ok") expect(outcome.text).toBe("transcript still wins");
  });

  test("malformed summary falls back to transcript parsing", () => {
    expect(parseStageSummary(`${STAGE_SUMMARY_PREFIX}{not json`)).toBeNull();
    const stdout =
      "PDFRC=0\nPDFSUMMARY {broken\n" +
      JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "legacy ok" }] } }) +
      "\n";
    const { outcome } = outcomeFromRun({ code: 0, stdout, stderr: "", timedOut: false }, SPEC);
    expect(outcome.kind).toBe("ok");
    if (outcome.kind === "ok") expect(outcome.text).toBe("legacy ok");
  });

  test("budget constants stay under the untouched transport caps", () => {
    // the driver self-bounds below the original 2 MB ssh cap so no transport
    // cap needs raising; frames + marker + stderr slack fit in the margin
    expect(STAGE_SUMMARY_MAX_BYTES + STAGE_TRANSCRIPT_MAX_BYTES + 100_000).toBeLessThan(SH_STDOUT_CAP);
    expect(STAGE_SUMMARY_MAX_BYTES + STAGE_TRANSCRIPT_MAX_BYTES + 100_000).toBeLessThan(4_000_000);
  });

  // the driver's in-box condenser runs on node; a dev host without node cannot
  // exercise that path (the script itself is covered above with the test runtime)
  const hasNode = spawnSync("node", ["--version"], { encoding: "utf8" }).status === 0;
  test.skipIf(!hasNode)("STAGE_DRIVER end-to-end: bash + heredoc + node produce a bounded summary frame", () => {
    const dir = mkdtempSync(join(tmpdir(), "pdf-driver-"));
    const home = join(dir, "home");
    const repo = join(dir, "repo");
    const fakePi = join(dir, "pi");
    const rawPath = join(dir, "raw.jsonl");
    const raw = hugeValidStream();
    writeFileSync(rawPath, raw);
    writeFileSync(
      fakePi,
      `#!/usr/bin/env bash\ncat "$FAKE_PI_JSONL"\n`
    );
    chmodSync(fakePi, 0o755);
    mkdirSync(home, { recursive: true });
    mkdirSync(repo, { recursive: true });
    const envSh = [
      `export PI_BIN='${fakePi}'`,
      `export REPO_DIR='${repo}'`,
      `export PDF_GATES=0`,
      `export PDF_RESTORE=0`,
      `export PDF_BRANCH=factory/issue-1`,
      `export PDF_BASE=main`,
      `export FAKE_PI_JSONL='${rawPath}'`,
    ].join("\n");
    const payload = [
      `PDFENV ${Buffer.from(envSh, "utf8").toString("base64")}`,
      `PDFARGS ${Buffer.from(["--mode", "json"].join("\0"), "utf8").toString("base64")}`,
      `PDFPROMPT ${Buffer.from("do the thing", "utf8").toString("base64")}`,
    ].join("\n") + "\n";
    const r = spawnSync("bash", ["-c", STAGE_DRIVER], { input: payload, env: { ...process.env, HOME: home }, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout.startsWith("PDFRC=0\n" + STAGE_SUMMARY_PREFIX)).toBe(true);
    expect(Buffer.byteLength(r.stdout)).toBeLessThan(4_000_000);
    const { outcome, raw: saved } = outcomeFromRun({ code: 0, stdout: r.stdout, stderr: r.stderr, timedOut: false }, SPEC);
    expect(outcome.kind).toBe("ok");
    if (outcome.kind === "ok") {
      expect(outcome.text).toBe("FINAL ANSWER: all work is complete.");
      expect(outcome.usage?.input_tokens).toBeGreaterThan(0);
    }
    expect(saved).toContain("FINAL ANSWER: all work is complete.");
    expect(saved).not.toContain(STAGE_SUMMARY_PREFIX);

    // The exec-transport variant (boxd/daytona/e2b/instavm) feeds the same
    // payload through env assignments instead of stdin read lines.
    const env = {
      ...process.env,
      HOME: home,
      PDF_L_ENV: `PDFENV ${Buffer.from(envSh, "utf8").toString("base64")}`,
      PDF_L_ARGS: `PDFARGS ${Buffer.from(["--mode", "json"].join("\0"), "utf8").toString("base64")}`,
      PDF_L_PROMPT: `PDFPROMPT ${Buffer.from("do the thing", "utf8").toString("base64")}`,
    };
    const r2 = spawnSync("bash", ["-c", stageScriptFor()], { env, encoding: "utf8" });
    expect(r2.status).toBe(0);
    expect(r2.stdout.startsWith("PDFRC=0\n" + STAGE_SUMMARY_PREFIX)).toBe(true);
    const o2 = outcomeFromRun({ code: 0, stdout: r2.stdout, stderr: r2.stderr, timedOut: false }, SPEC);
    expect(o2.outcome.kind).toBe("ok");
  });
});

function bigOf(ch: string) {
  return ch.repeat(100_000);
}
