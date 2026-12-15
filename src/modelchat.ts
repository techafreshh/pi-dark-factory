import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveModels } from "./config";
import { modelsJsonPath } from "./models-admin";
import { sh } from "./sh";
import type { RepoConfig } from "./types";

/**
 * One-shot streaming chat completion through a provider's OpenAI-compatible
 * endpoint — the shared transport for factory-side model helpers (the PRD
 * slicer and the onboarding DESIGN.md drafter). No tools and no agent harness:
 * plain HTTP via curl, for the two cliffs proven live:
 *
 * 1. non-streaming POSTs: the ClinePass pool hangs forever on big reasoning
 *    prompts (zero bytes, no error) while streaming the same request answers
 *    immediately — opencode never trips this because it always streams.
 * 2. Bun.fetch -> Bun.serve streaming POST (client and keyrouter are both
 *    Bun) deadlocks the same way, even though curl against the identical
 *    endpoint streams fine — so this call shells out to curl.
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

export async function streamChatCompletion(opts: ChatCompletionOpts): Promise<string> {
  const label = opts.label ?? "chat";
  const timeoutMs = opts.timeoutMs ?? 900_000;
  const models = resolveModels(opts.cfg, opts.stage);
  const providers = JSON.parse(readFileSync(modelsJsonPath(), "utf8")) as {
    providers: Record<string, { baseUrl: string; apiKey: string }>;
  };
  const provider = providers.providers[models.base.provider];
  if (!provider?.baseUrl) throw new Error(`${label}: provider ${models.base.provider} has no baseUrl in ~/.pi/agent/models.json`);
  const body = JSON.stringify({
    model: models.base.model,
    max_tokens: opts.maxTokens ?? 16384,
    stream: true,
    reasoning_effort: opts.reasoningEffort ?? "low",
    messages: [
      { role: "system", content: opts.system },
      { role: "user", content: opts.user },
    ],
  });
  const safeLabel = label.replace(/[^a-z0-9_-]+/gi, "-").slice(0, 24) || "chat";
  const scratch = join(tmpdir(), `pdf-${safeLabel}`);
  mkdirSync(scratch, { recursive: true });
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const bodyFile = join(scratch, `body-${stamp}.json`);
  const outFile = join(scratch, `raw-${stamp}.sse`);
  writeFileSync(bodyFile, body);
  try {
    const res = await sh(
      [
        "curl", "-sN", "--max-time", String(Math.floor(timeoutMs / 1000)),
        "-X", "POST", `${provider.baseUrl}/chat/completions`,
        "-H", "content-type: application/json",
        "-H", `authorization: Bearer ${provider.apiKey}`,
        "--data-binary", `@${bodyFile}`, "-o", outFile,
      ],
      { timeoutMs: timeoutMs + 15_000 }
    );
    if (res.code !== 0) throw new Error(`${label} curl exited ${res.code}`);
  } finally {
    try { rmSync(bodyFile); } catch {}
  }
  let text = "";
  try {
    for (const rawLine of readFileSync(outFile, "utf8").split("\n")) {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const ev = JSON.parse(payload) as any;
        // both the bare OpenAI shape and the pass pool's {"data":{...}} wrapper
        const delta = ev?.choices?.[0]?.delta?.content ?? ev?.data?.choices?.[0]?.delta?.content;
        if (typeof delta === "string" && delta) text += delta;
      } catch { /* keep-alive or split frame */ }
    }
  } finally {
    try { rmSync(outFile); } catch {}
  }
  if (!text.trim()) throw new Error(`${label} failed: empty streamed completion (check provider quota/max_tokens)`);
  return text;
}
