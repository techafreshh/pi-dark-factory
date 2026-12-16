import { afterEach, describe, expect, test } from "bun:test";
import { buildModelChatRequest, parseStreamedCompletion, resolveProviderApiKey } from "../src/modelchat";

const saved = { ...process.env };
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});

describe("resolveProviderApiKey", () => {
  test("passes a literal key through and treats empty as keyless", () => {
    expect(resolveProviderApiKey("p", "sk-literal")).toBe("sk-literal");
    expect(resolveProviderApiKey("p", "  sk-trimmed  ")).toBe("sk-trimmed");
    expect(resolveProviderApiKey("p", "")).toBeNull();
    expect(resolveProviderApiKey("p", undefined)).toBeNull();
    expect(resolveProviderApiKey("p", 42)).toBeNull();
  });

  test("resolves $NAME and ${NAME} from the environment", () => {
    process.env.PDF_TEST_PROVIDER_KEY = "env-secret";
    expect(resolveProviderApiKey("p", "$PDF_TEST_PROVIDER_KEY")).toBe("env-secret");
    expect(resolveProviderApiKey("p", "${PDF_TEST_PROVIDER_KEY}")).toBe("env-secret");
  });

  test("fails clearly on an unset env reference and on !command keys", () => {
    delete process.env.PDF_TEST_MISSING_KEY;
    expect(() => resolveProviderApiKey("p", "$PDF_TEST_MISSING_KEY", "design")).toThrow(/design: provider p apiKey references \$PDF_TEST_MISSING_KEY/);
    expect(() => resolveProviderApiKey("p", "!security find-generic-password -s key", "slicer")).toThrow(/!command apiKey/);
  });
});

describe("buildModelChatRequest (provider api dialect)", () => {
  const o = { model: "m-1", system: "sys", user: "usr", maxTokens: 16384, reasoningEffort: "low" };

  test("/responses posts with instructions/input/reasoning", () => {
    const req = buildModelChatRequest({ baseUrl: "https://api.subq.ai/v1/", api: "/responses" }, o);
    expect(req.url).toBe("https://api.subq.ai/v1/responses");
    expect(req.auth).toBe("bearer");
    expect(req.body).toEqual({
      model: "m-1",
      instructions: "sys",
      input: "usr",
      max_output_tokens: 16384,
      reasoning: { effort: "low" },
      stream: true,
    });
  });

  test("/chat/completions keeps the chat/completions shape", () => {
    const req = buildModelChatRequest({ baseUrl: "https://api.example/v1", api: "/chat/completions" }, o);
    expect(req.url).toBe("https://api.example/v1/chat/completions");
    expect(req.auth).toBe("bearer");
    expect(req.body).toEqual({
      model: "m-1",
      max_tokens: 16384,
      stream: true,
      reasoning_effort: "low",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "usr" },
      ],
    });
    // legacy Pi dialect token still builds the same request
    const legacy = buildModelChatRequest({ baseUrl: "https://api.example/v1", api: "openai-completions" }, o);
    expect(legacy).toEqual(req);
  });

  test("/messages posts the Anthropic Messages shape with x-api-key auth", () => {
    const req = buildModelChatRequest({ baseUrl: "https://api.anthropic.com/v1", api: "/messages" }, o);
    expect(req.url).toBe("https://api.anthropic.com/v1/messages");
    expect(req.auth).toBe("x-api-key");
    expect(req.headers).toEqual({ "anthropic-version": "2023-06-01" });
    expect(req.body).toEqual({
      model: "m-1",
      max_tokens: 16384,
      stream: true,
      system: "sys",
      messages: [{ role: "user", content: "usr" }],
    });
  });

  test("unknown endpoint paths fail with the supported list", () => {
    expect(() => buildModelChatRequest({ baseUrl: "https://api.example/v1", api: "/unknown" }, o)).toThrow(
      /\/chat\/completions, \/responses, \/messages/
    );
  });
});

describe("parseStreamedCompletion (both SSE dialects)", () => {
  test("Responses output_text deltas become the completion text", () => {
    const sse = [
      "event: response.created",
      'data: {"type":"response.created","response":{"id":"resp_1","output":[]}}',
      "event: response.output_text.delta",
      'data: {"type":"response.output_text.delta","delta":"Hello "}',
      "event: response.output_text.delta",
      'data: {"type":"response.output_text.delta","delta":"world"}',
      "event: response.completed",
      'data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"Hello world"}]}]}}',
    ].join("\n");
    expect(parseStreamedCompletion(sse)).toEqual({ text: "Hello world" });
  });

  test("falls back to the completed response output when no deltas arrived", () => {
    const sse = [
      "event: response.completed",
      'data: {"type":"response.completed","response":{"output":[{"type":"reasoning"},{"type":"message","content":[{"type":"output_text","text":"final answer"}]}]}}',
    ].join("\n");
    expect(parseStreamedCompletion(sse).text).toBe("final answer");
  });

  test("surfaces Responses error events", () => {
    const sse = [
      "event: response.failed",
      'data: {"type":"response.failed","response":{"error":{"message":"context_length_exceeded"}}}',
    ].join("\n");
    expect(parseStreamedCompletion(sse)).toEqual({ text: "", error: "context_length_exceeded" });
  });

  test("reports an incomplete response (max_output_tokens consumed by reasoning)", () => {
    const sse = [
      "event: response.incomplete",
      'data: {"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"},"output":[]}}',
    ].join("\n");
    expect(parseStreamedCompletion(sse)).toEqual({ text: "", error: "response incomplete (max_output_tokens)" });
  });

  test("keeps Chat Completions delta parsing (bare and wrapped shapes)", () => {
    const sse = [
      'data: {"choices":[{"delta":{"role":"assistant","content":""}}]}',
      'data: {"choices":[{"delta":{"content":"OK"}}]}',
      'data: {"data":{"choices":[{"delta":{"content":"!"}}]}}',
      "data: [DONE]",
    ].join("\n");
    expect(parseStreamedCompletion(sse)).toEqual({ text: "OK!" });
  });

  test("parses Anthropic content_block_delta text_delta events and error events", () => {
    const sse = [
      "event: message_start",
      'data: {"type":"message_start","message":{"id":"msg_1","role":"assistant"}}',
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi "}}',
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"there"}}',
      "event: message_stop",
      'data: {"type":"message_stop"}',
    ].join("\n");
    expect(parseStreamedCompletion(sse)).toEqual({ text: "Hi there" });

    const failure = 'data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
    expect(parseStreamedCompletion(failure)).toEqual({ text: "", error: "Overloaded" });
  });
});
