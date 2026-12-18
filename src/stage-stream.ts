/**
 * Stage stream condensation — keeps machine-stage outcomes authoritative no
 * matter how verbose `pi --mode json` gets.
 *
 * The wire bug this closes (2026-12-17, kintsugi #84 + repoint #1): machine
 * transports cap captured stdout (ssh sh() 2 MB, the exec wrappers and the
 * Docker Cloud SDK 4 MB). STAGE_DRIVER printed its PDFRC marker and then
 * catted the whole event stream, so a long stage's stdout lost the tail —
 * every final `message_end` / `agent_end` — and the host read the truncated
 * tail marker as "machine model produced no final text". The model did the
 * work (and billed the tokens); only the capture lost the answer.
 *
 * The fix has two halves inside the stage driver:
 *   1. A tiny node script (the same runtime pi itself needs) reads the full
 *      JSONL file once after pi exits and computes the outcome summary with
 *      the exact parseEventStream semantics (final text, summed usage, error
 *      hint). The summary rides a one-line `PDFSUMMARY <json>` frame right
 *      after the marker — the head of stdout, which every transport keeps.
 *   2. The same script emits a condensed transcript: delta spam, duplicated
 *      turn/agent snapshots and giant tool/thinking payloads are capped or
 *      dropped, and the total is bounded to STAGE_TRANSCRIPT_MAX_BYTES. It
 *      stays useful for the dashboard/sessionlog and for forensics while
 *      never crowding the summary or the transport budget.
 *
 * All machine lanes (instabox ssh, boxd, daytona, e2b, instavm, docker-cloud)
 * share STAGE_DRIVER, so this fixes them together.
 */
import type { Usage } from "./types";
import type { ParsedEvents } from "./pievents";

/** Byte budget for the `PDFSUMMARY` JSON line (including the final answer
 *  text). A normal plan/review is a few KB; the cap only bites pathological
 *  output and is applied BEFORE escaping so the emitted line is bounded. */
export const STAGE_SUMMARY_MAX_BYTES = 900_000;

/** Byte budget for the condensed transcript that follows the summary. The
 *  worst-case stage stdout is summary + transcript + frames (~1.8 MB), below
 *  the smallest transport cap in the fleet (the 2 MB ssh reader,
 *  SH_STDOUT_CAP in sh.ts) as well as the 4 MB exec-wrapper/Docker Cloud SDK
 *  caps. The header
 *  summary is independent of this: even a clipped transcript never changes
 *  the parsed outcome. */
export const STAGE_TRANSCRIPT_MAX_BYTES = 900_000;

export const STAGE_SUMMARY_PREFIX = "PDFSUMMARY ";

/** The in-box node script. Self-contained (no imports beyond node builtins)
 *  because it is written to a temp file inside the sandbox.
 *
 *  KEEP IN SYNC with src/pievents.ts: the summary must reproduce
 *  parseEventStream exactly — usage precedence message_end > turn_end >
 *  agent_end (never a mixture), cache read/write folded into input, reasoning
 *  into output, and only real assistant text may become the final answer.
 *  test/stage-stream.test.ts asserts the two agree on its fixtures. */
export const STAGE_CONDENSE_JS = [
  `"use strict";`,
  `const fs = require("node:fs");`,
  `const readline = require("node:readline");`,
  `const rawPath = process.argv[2];`,
  `const compactPath = process.argv[3];`,
  `const summaryPath = process.argv[4];`,
  `const SUMMARY_MAX_BYTES = ${STAGE_SUMMARY_MAX_BYTES};`,
  `const TRANSCRIPT_MAX_BYTES = ${STAGE_TRANSCRIPT_MAX_BYTES};`,
  `const ASSISTANT_TEXT_CAP = 200000;`,
  `const THINKING_CAP = 4000;`,
  `const TOOL_TEXT_CAP = 2000;`,
  `function capText(s, max) {`,
  `  if (typeof s !== "string") return s;`,
  `  return s.length > max ? s.slice(0, max) + "…[truncated]" : s;`,
  `}`,
  `function capUtf8(s, maxBytes) {`,
  `  if (s === null || typeof s !== "string") return s;`,
  `  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;`,
  `  let lo = 0, hi = s.length;`,
  `  while (lo < hi) {`,
  `    const mid = Math.ceil((lo + hi) / 2);`,
  `    if (Buffer.byteLength(s.slice(0, mid), "utf8") <= maxBytes) lo = mid;`,
  `    else hi = mid - 1;`,
  `  }`,
  `  return s.slice(0, lo) + "\\n…[truncated " + (s.length - lo) + " chars to fit the stage summary budget]";`,
  `}`,
  `function textOfMessage(message) {`,
  `  if (!message || !Array.isArray(message.content)) return "";`,
  `  return message.content`,
  `    .filter((b) => b && b.type === "text" && typeof b.text === "string")`,
  `    .map((b) => b.text)`,
  `    .join("");`,
  `}`,
  `function extractUsage(u) {`,
  `  if (!u || typeof u !== "object") return null;`,
  `  const input = u.inputTokens ?? u.input_tokens ?? u.promptTokens ?? u.prompt_tokens ?? u.input;`,
  `  const output = u.outputTokens ?? u.output_tokens ?? u.completionTokens ?? u.completion_tokens ?? u.output;`,
  `  const reasoning = u.reasoningTokens ?? u.reasoning ?? 0;`,
  `  const costRaw = u.cost;`,
  `  const cost =`,
  `    typeof costRaw === "number"`,
  `      ? costRaw`,
  `      : costRaw && typeof costRaw === "object" && typeof costRaw.total === "number"`,
  `        ? costRaw.total`,
  `        : undefined;`,
  `  const cache =`,
  `    Number(u.cacheRead ?? u.cacheReadTokens ?? u.cache_read_input_tokens ?? u.cache_read ?? 0) +`,
  `    Number(u.cacheWrite ?? u.cacheWriteTokens ?? u.cache_creation_input_tokens ?? u.cache_write ?? 0);`,
  `  if (input === undefined && output === undefined && cache === 0) return null;`,
  `  const out = { input_tokens: Number(input ?? 0) + cache, output_tokens: Number(output ?? 0) + Number(reasoning ?? 0) };`,
  `  if (cost !== undefined) out.cost = cost;`,
  `  return out;`,
  `}`,
  `function addUsage(into, u) {`,
  `  if (!u) return into;`,
  `  if (!into) return Object.assign({}, u);`,
  `  const out = {`,
  `    input_tokens: into.input_tokens + u.input_tokens,`,
  `    output_tokens: into.output_tokens + u.output_tokens,`,
  `    cost: (into.cost ?? 0) + (u.cost ?? 0) || undefined,`,
  `  };`,
  `  return out;`,
  `}`,
  `function capValue(v, max, depth) {`,
  `  if (typeof v === "string") return capText(v, max);`,
  `  if (v === null || typeof v !== "object") return v;`,
  `  if ((depth || 0) > 6) return "[truncated]";`,
  `  if (Array.isArray(v)) return v.map((x) => capValue(x, max, (depth || 0) + 1));`,
  `  const out = {};`,
  `  for (const k of Object.keys(v)) out[k] = capValue(v[k], max, (depth || 0) + 1);`,
  `  return out;`,
  `}`,
  `function compactMessage(msg) {`,
  `  if (!msg || typeof msg !== "object") return msg;`,
  `  const role = msg.role;`,
  `  const out = { role };`,
  `  if (role === "assistant" || role === "toolResult") {`,
  `    if (Array.isArray(msg.content)) {`,
  `      out.content = [];`,
  `      for (const part of msg.content) {`,
  `        if (!part || typeof part !== "object") continue;`,
  `        if (part.type === "text") {`,
  `          out.content.push({ type: "text", text: capText(String(part.text ?? ""), role === "toolResult" ? TOOL_TEXT_CAP : ASSISTANT_TEXT_CAP) });`,
  `        } else if (part.type === "thinking") {`,
  `          out.content.push({ type: "thinking", thinking: capText(String(part.thinking ?? ""), THINKING_CAP) });`,
  `        } else if (part.type === "toolCall") {`,
  `          // surfaced by tool_execution_start; omit the duplicate`,
  `        } else {`,
  `          out.content.push({ type: String(part.type || "unknown") });`,
  `        }`,
  `      }`,
  `    }`,
  `    if (msg.stopReason !== undefined) out.stopReason = msg.stopReason;`,
  `    if (msg.errorMessage !== undefined) out.errorMessage = msg.errorMessage;`,
  `    if (msg.usage !== undefined) out.usage = msg.usage;`,
  `    if (msg.timestamp !== undefined) out.timestamp = msg.timestamp;`,
  `  }`,
  `  return out;`,
  `}`,
  `function compactEvent(e) {`,
  `  if (!e || typeof e !== "object") return null;`,
  `  const type = e.type;`,
  `  if (type === "message_end" || type === "message" || type === "message_start") {`,
  `    const role = e.message && e.message.role;`,
  `    if (role !== "assistant" && role !== "toolResult") return null;`,
  `    return { type, message: compactMessage(e.message) };`,
  `  }`,
  `  if (type === "message_update" || type === "tool_execution_update") {`,
  `    const err = e.error ?? (e.assistantMessageEvent && e.assistantMessageEvent.error);`,
  `    return err ? { type, error: capText(String(err), 1000) } : null;`,
  `  }`,
  `  if (type === "turn_end") {`,
  `    const u = e.message && e.message.usage !== undefined ? e.message.usage : e.usage;`,
  `    return u !== undefined ? { type: "turn_end", message: { role: "assistant", usage: u } } : { type: "turn_end" };`,
  `  }`,
  `  if (type === "agent_end") {`,
  `    const out = { type: "agent_end" };`,
  `    if (typeof e.willRetry === "boolean") out.willRetry = e.willRetry;`,
  `    return out;`,
  `  }`,
  `  if (type === "tool_execution_start") {`,
  `    const line = JSON.stringify({ type, toolCallId: e.toolCallId, toolName: e.toolName, args: capValue(e.args, 4000) });`,
  `    if (line.length > 30000) return { type, toolCallId: e.toolCallId, toolName: e.toolName, args: { truncated: true } };`,
  `    return line;`,
  `  }`,
  `  if (type === "tool_execution_end") {`,
  `    const out = { type, toolCallId: e.toolCallId, toolName: e.toolName };`,
  `    if (e.isError !== undefined) out.isError = e.isError;`,
  `    if (e.durationMs !== undefined) out.durationMs = e.durationMs;`,
  `    return out;`,
  `  }`,
  `  if (type === "session" || type === "agent_start" || type === "turn_start" || type === "agent_settled") {`,
  `    const line = JSON.stringify(e);`,
  `    return line.length <= 4096 ? line : { type };`,
  `  }`,
  `  if (e.error || (typeof type === "string" && type.includes("error"))) {`,
  `    return { type: String(type || "error"), error: capText(String(e.error ?? e.message ?? ""), 1000) };`,
  `  }`,
  `  const line = JSON.stringify(e);`,
  `  if (line && line.length <= 4096) return line;`,
  `  return { type: String(type || "unknown"), truncated: true };`,
  `}`,
  `async function main() {`,
  `  let assistantText = null;`,
  `  let errorHint = null;`,
  `  const buckets = { message_end: null, turn_end: null, agent_end: null };`,
  `  let headerLine = null;`,
  `  const body = [];`,
  `  let bodyBytes = 0;`,
  `  let stream;`,
  `  try { stream = fs.createReadStream(rawPath, { encoding: "utf8" }); } catch { stream = null; }`,
  `  if (stream) {`,
  `    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });`,
  `    for await (const line of rl) {`,
  `      const trimmed = line.trim();`,
  `      if (!trimmed) continue;`,
  `      let e;`,
  `      try { e = JSON.parse(trimmed); } catch { continue; }`,
  `      if (!e || typeof e !== "object") continue;`,
  `      const type = e.type;`,
  `      if (type === "message_end") {`,
  `        const u = extractUsage(e.usage ?? (e.message && e.message.usage));`,
  `        if (u) buckets.message_end = addUsage(buckets.message_end, u);`,
  `        if (e.message && e.message.role === "assistant") {`,
  `          if (e.message.stopReason === "error") {`,
  `            errorHint = String(e.message.errorMessage ?? e.errorMessage ?? "model stream error").slice(0, 500);`,
  `            assistantText = null;`,
  `          } else {`,
  `            const t = textOfMessage(e.message);`,
  `            if (t) assistantText = t;`,
  `          }`,
  `        }`,
  `      } else if (type === "turn_end") {`,
  `        const u = extractUsage(e.usage ?? (e.message && e.message.usage));`,
  `        if (u) buckets.turn_end = addUsage(buckets.turn_end, u);`,
  `      } else if (type === "agent_end") {`,
  `        const u = extractUsage(e.usage ?? (e.message && e.message.usage));`,
  `        if (u) buckets.agent_end = addUsage(buckets.agent_end, u);`,
  `        if (assistantText === null && Array.isArray(e.messages)) {`,
  `          const last = [...e.messages].reverse().find((m) => m && m.role === "assistant");`,
  `          const t = last ? textOfMessage(last) : "";`,
  `          if (t) assistantText = t;`,
  `        }`,
  `      } else {`,
  `        if (typeof type === "string" && type.includes("error")) errorHint = String(e.error ?? e.message ?? trimmed).slice(0, 500);`,
  `        if (e.error) errorHint = String(e.error).slice(0, 500);`,
  `      }`,
  `      const ce = compactEvent(e);`,
  `      if (ce === null) continue;`,
  `      const s = typeof ce === "string" ? ce : JSON.stringify(ce);`,
  `      if (!s) continue;`,
  `      if (type === "session") { headerLine = s; continue; }`,
  `      body.push(s);`,
  `      bodyBytes += Buffer.byteLength(s, "utf8") + 1;`,
  `    }`,
  `  }`,
  `  let finalBody = body;`,
  `  let truncated = false;`,
  `  const truncLine = JSON.stringify({ type: "transcript_truncated", note: "older events omitted to fit the stage capture budget" });`,
  `  let headerBytes = headerLine ? Buffer.byteLength(headerLine, "utf8") + 1 : 0;`,
  `  if (headerBytes + bodyBytes > TRANSCRIPT_MAX_BYTES) {`,
  `    truncated = true;`,
  `    const budget = Math.max(0, TRANSCRIPT_MAX_BYTES - headerBytes - Buffer.byteLength(truncLine, "utf8") - 1);`,
  `    const kept = [];`,
  `    let used = 0;`,
  `    for (let i = body.length - 1; i >= 0; i--) {`,
  `      const b = Buffer.byteLength(body[i], "utf8") + 1;`,
  `      if (used + b > budget) break;`,
  `      kept.push(body[i]);`,
  `      used += b;`,
  `    }`,
  `    kept.reverse();`,
  `    finalBody = kept;`,
  `  }`,
  `  const pieces = [];`,
  `  if (headerLine) pieces.push(headerLine);`,
  `  if (truncated) pieces.push(truncLine);`,
  `  pieces.push(...finalBody);`,
  `  fs.writeFileSync(compactPath, pieces.length ? pieces.join("\\n") + "\\n" : "");`,
  `  let summaryText = assistantText;`,
  `  let summaryJson = "";`,
  `  const usage = buckets.message_end ?? buckets.turn_end ?? buckets.agent_end;`,
  `  for (let attempt = 0; attempt < 16; attempt++) {`,
  `    summaryJson = JSON.stringify({ assistantText: summaryText, usage: usage ?? null, errorHint: errorHint ?? null });`,
  `    const size = Buffer.byteLength(summaryJson, "utf8");`,
  `    if (size <= SUMMARY_MAX_BYTES) break;`,
  `    if (summaryText === null) break;`,
  `    const current = Buffer.byteLength(summaryText, "utf8");`,
  `    if (current === 0) break;`,
  `    // JSON escaping (quotes/backslashes/newlines) can double the text bytes;`,
  `    // shrink proportionally instead of peeling fixed slices off per pass.`,
  `    const ratio = size / Math.max(1, current);`,
  `    const remove = Math.ceil((size - SUMMARY_MAX_BYTES) / ratio) + 1024;`,
  `    const target = Math.max(0, current - remove);`,
  `    const next = capUtf8(summaryText, target);`,
  `    if (next === summaryText) break;`,
  `    summaryText = next;`,
  `  }`,
  `  fs.writeFileSync(summaryPath, summaryJson);`,
  `}`,
  `main().catch((e) => { console.error(String((e && e.stack) || e)); process.exit(1); });`,
].join("\n");

/** Parse the authoritative `PDFSUMMARY <json>` frame emitted by the stage
 *  driver. Returns null on anything malformed so the caller can fall back to
 *  parsing the transcript (old drivers and tests still emit plain JSONL). */
export function parseStageSummary(line: string): ParsedEvents | null {
  const raw = line.startsWith(STAGE_SUMMARY_PREFIX) ? line.slice(STAGE_SUMMARY_PREFIX.length) : line;
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const assistantText = typeof parsed.assistantText === "string" ? parsed.assistantText : null;
  const errorHint = typeof parsed.errorHint === "string" ? parsed.errorHint : null;
  let usage: Usage | null = null;
  const u = parsed.usage;
  if (u && typeof u === "object" && Number.isFinite(Number(u.input_tokens)) && Number.isFinite(Number(u.output_tokens))) {
    usage = { input_tokens: Number(u.input_tokens), output_tokens: Number(u.output_tokens) };
    if (typeof u.cost === "number" && Number.isFinite(u.cost)) usage.cost = u.cost;
  }
  return { assistantText, usage, errorHint };
}
