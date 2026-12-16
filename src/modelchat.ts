import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveModels } from "./config";
import { modelsJsonPath } from "./models-admin";
import { resolveModelDialect, supportedDialectPaths } from "./model-dialects";
import { sh } from "./sh";
import type { RepoConfig } from "./types";

/**
 * One-shot streaming completion through a provider's completion endpoint —
 * the shared transport for factory-side model helpers (the PRD slicer and
 * the onboarding DESIGN.md drafter). No tools and no agent harness: plain
 * HTTP via curl, for the two cliffs proven live:
 *
 * 1. non-streaming POSTs: the ClinePass pool hangs forever on big reasoning
 *    prompts (zero bytes, no error) while streaming the same request answers
 *    immediately — opencode never trips this because it always streams.
 * 2. Bun.fetch -> Bun.serve streaming POST (client and keyrouter are both
 *    Bun) deadlocks the same way, even though curl against the identical
 *    endpoint streams fine — so this call shells out to curl.
 *
 * The endpoint path comes from the provider's `api` field (`/chat/completions`,
 * `/responses` or `/messages`; legacy Pi dialect tokens are accepted too).
 * Each path gets its own request body and SSE parser; adding a new wire
 * format is one entry in model-dialects.ts, never a provider-name branch.
 *
 * The provider key never rides curl's argv: curl reads it from a 600-mode
 * config file deleted in the same finally as the body/response temp files.
 */
export interface ChatCompletionOpts {
  cfg: RepoConfig;
  /** stage whose model chain is used (plan for slicer/design) */
  stage: string;
  system: string;
  user: string;
  maxTokens?: number;
  reasoningEffort?: string;
  timeoutMs?: number;
  /** short label used in error messages and temp file names */
  label?: string;
}

/** Resolve the raw models.json apiKey value the way pi does: a literal is
 *  used as-is, `$NAME` / `${NAME}` reads the environment, and `!command` is
 *  explicitly refused (this transport must not run shell commands from a
 *  roster file). Empty/null = keyless provider (no Authorization header). */
export function resolveProviderApiKey(providerId: string, raw: unknown, label = "chat"): string | null {
  const key = typeof raw === "string" ? raw.trim() : "";
  if (!key) return null;
  if (key.startsWith("!"))
    throw new Error(
      `${label}: provider ${providerId} uses a !command apiKey — the direct chat transport cannot execute command-backed keys (use a literal key or apiKeyEnv)`
    );
  const env = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(key);
  if (env) {
    const name = env[1] ?? env[2];
    const value = process.env[name];
    if (!value)
      throw new Error(`${label}: provider ${providerId} apiKey references $${name}, but that environment variable is unset`);
    return value;
  }
  return key;
}

function escapeCurlConfigValue(s: string): string {
  // curl --config quoted strings: backslash and double quote are escaped; a
  // newline would end the directive, so collapse it.
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ");
}

export interface ModelChatProvider {
  baseUrl: string;
  api?: string;
}

export interface ModelChatRequest {
  url: string;
  body: Record<string, unknown>;
  auth: "bearer" | "x-api-key";
  headers?: Record<string, string>;
}

/** Build the streaming request for the provider's configured endpoint path. */
export function buildModelChatRequest(
  provider: ModelChatProvider,
  o: { model: string; system: string; user: string; maxTokens: number; reasoningEffort: string }
): ModelChatRequest {
  const dialect = resolveModelDialect(provider.api ?? "/chat/completions");
  if (!dialect)
    throw new Error(
      `unsupported provider api endpoint ${JSON.stringify(provider.api)} — expected one of ${supportedDialectPaths()}`
    );
  const base = provider.baseUrl.replace(/\/+$/, "");
  if (dialect.path === "/responses") {
    return {
      url: `${base}/responses`,
      auth: "bearer",
      body: {
        model: o.model,
        instructions: o.system,
        input: o.user,
        max_output_tokens: o.maxTokens,
        reasoning: { effort: o.reasoningEffort },
        stream: true,
      },
    };
  }
  if (dialect.path === "/messages") {
    return {
      url: `${base}/messages`,
      auth: "x-api-key",
      headers: { "anthropic-version": "2023-06-01" },
      body: {
        model: o.model,
        max_tokens: o.maxTokens,
        stream: true,
        system: o.system,
        messages: [{ role: "user", content: o.user }],
      },
    };
  }
  return {
    url: `${base}/chat/completions`,
    auth: "bearer",
    body: {
      model: o.model,
      max_tokens: o.maxTokens,
      stream: true,
      reasoning_effort: o.reasoningEffort,
      messages: [
        { role: "system", content: o.system },
        { role: "user", content: o.user },
      ],
    },
  };
}

function responsesOutputText(response: any): string {
  if (typeof response?.output_text === "string") return response.output_text;
  let text = "";
  for (const item of Array.isArray(response?.output) ? response.output : []) {
    if (item?.type !== "message") continue;
    for (const part of Array.isArray(item.content) ? item.content : []) {
      if (part?.type === "output_text" && typeof part.text === "string") text += part.text;
    }
  }
  return text;
}

/** Extract streamed text from any supported dialect's SSE body (Chat
 *  Completions chunks, Responses output_text deltas, or Anthropic
 *  content_block_delta text deltas). */
export function parseStreamedCompletion(raw: string): { text: string; error?: string } {
  let text = "";
  let completedText = "";
  let error: string | undefined;
  for (const rawLine of raw.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    let ev: any;
    try {
      ev = JSON.parse(payload);
    } catch {
      continue; /* keep-alive or split frame */
    }
    if (ev?.type === "response.output_text.delta" && typeof ev.delta === "string") {
      text += ev.delta;
      continue;
    }
    if (ev?.type === "content_block_delta" && ev?.delta?.type === "text_delta" && typeof ev.delta.text === "string") {
      text += ev.delta.text;
      continue;
    }
    if (ev?.type === "content_block_delta" && typeof ev?.delta?.text === "string") {
      text += ev.delta.text;
      continue;
    }
    if (ev?.type === "response.completed" || ev?.type === "response.done") {
      const done = responsesOutputText(ev.response ?? ev);
      if (done) completedText = done;
      continue;
    }
    if (ev?.type === "response.incomplete") {
      const reason = ev?.response?.incomplete_details?.reason ?? ev?.incomplete_details?.reason ?? "incomplete";
      if (!error) error = `response incomplete (${reason})`;
      const done = responsesOutputText(ev.response ?? ev);
      if (done) completedText = done;
      continue;
    }
    if (ev?.type === "response.failed" || ev?.type === "error") {
      const msg = ev?.response?.error?.message ?? ev?.error?.message ?? ev?.message;
      if (typeof msg === "string" && msg) error = msg;
      continue;
    }
    // Chat Completions chunks: bare OpenAI shape and the pass pool's {"data":...} wrapper
    const delta = ev?.choices?.[0]?.delta?.content ?? ev?.data?.choices?.[0]?.delta?.content;
    if (typeof delta === "string" && delta) text += delta;
  }
  if (!text && completedText) text = completedText;
  return error ? { text, error } : { text };
}

export async function streamChatCompletion(opts: ChatCompletionOpts): Promise<string> {
  const label = opts.label ?? "chat";
  const timeoutMs = opts.timeoutMs ?? 900_000;
  const models = resolveModels(opts.cfg, opts.stage);
  const providers = JSON.parse(readFileSync(modelsJsonPath(), "utf8")) as {
    providers: Record<
      string,
      {
        baseUrl?: string;
        api?: string;
        apiKey?: unknown;
        models?: { id?: string; maxTokens?: number }[];
      }
    >;
  };
  const provider = providers.providers[models.base.provider];
  if (!provider?.baseUrl) throw new Error(`${label}: provider ${models.base.provider} has no baseUrl in ~/.pi/agent/models.json`);
  const apiKey = resolveProviderApiKey(models.base.provider, provider.apiKey, label);
  // honor the model's configured output ceiling so a caller asking for a
  // generous cap (reasoning + answer share it on reasoning models) never
  // exceeds the model's own maxTokens
  const modelEntry = (provider.models ?? []).find((m) => m?.id === models.base.model);
  const requestedMax = opts.maxTokens ?? 16384;
  const maxTokens =
    typeof modelEntry?.maxTokens === "number" && modelEntry.maxTokens > 0
      ? Math.min(requestedMax, Math.floor(modelEntry.maxTokens))
      : requestedMax;
  const req = buildModelChatRequest(
    { baseUrl: provider.baseUrl, api: provider.api },
    {
      model: models.base.model,
      system: opts.system,
      user: opts.user,
      maxTokens,
      reasoningEffort: opts.reasoningEffort ?? "low",
    }
  );
  const body = JSON.stringify(req.body);
  const safeLabel = label.replace(/[^a-z0-9_-]+/gi, "-").slice(0, 24) || "chat";
  const scratch = join(tmpdir(), `pdf-${safeLabel}`);
  mkdirSync(scratch, { recursive: true });
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const bodyFile = join(scratch, `body-${stamp}.json`);
  const outFile = join(scratch, `raw-${stamp}.sse`);
  const configFile = join(scratch, `curl-${stamp}.conf`);
  writeFileSync(bodyFile, body);
  writeFileSync(
    configFile,
    [
      `header = "content-type: application/json"`,
      ...(apiKey
        ? [
            req.auth === "x-api-key"
              ? `header = "x-api-key: ${escapeCurlConfigValue(apiKey)}"`
              : `header = "authorization: Bearer ${escapeCurlConfigValue(apiKey)}"`,
          ]
        : []),
      ...Object.entries(req.headers ?? {}).map(
        ([k, v]) => `header = "${escapeCurlConfigValue(k)}: ${escapeCurlConfigValue(v)}"`
      ),
      "",
    ].join("\n"),
    { mode: 0o600 }
  );
  try {
    const res = await sh(
      [
        "curl", "-sN", "--max-time", String(Math.floor(timeoutMs / 1000)),
        "-X", "POST", req.url,
        "--config", configFile,
        "--data-binary", `@${bodyFile}`, "-o", outFile,
      ],
      { timeoutMs: timeoutMs + 15_000 }
    );
    if (res.code !== 0) {
      const detail = res.stderr.trim().slice(0, 300);
      throw new Error(`${label} curl exited ${res.code}${res.timedOut ? " (timed out)" : ""}${detail ? `: ${detail}` : ""}`);
    }
    const parsed = parseStreamedCompletion(readFileSync(outFile, "utf8"));
    if (!parsed.text.trim())
      throw new Error(
        `${label} failed: ${parsed.error ?? "empty streamed completion (check provider quota/max_tokens)"}`
      );
    return parsed.text;

  } finally {
    for (const f of [bodyFile, configFile, outFile]) {
      try { rmSync(f); } catch {}
    }
  }
}
