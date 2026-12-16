import { describe, expect, test } from "bun:test";
import {
  MODEL_DIALECTS,
  modelDialectPath,
  modelDialectPiApi,
  resolveModelDialect,
  supportedDialectPaths,
} from "../src/model-dialects";

describe("model dialect paths", () => {
  test("endpoint paths map to the Pi dialect tokens stored in models.json", () => {
    expect(resolveModelDialect("/chat/completions")).toMatchObject({
      path: "/chat/completions",
      piApi: "openai-completions",
      auth: "bearer",
    });
    expect(resolveModelDialect("/responses")).toMatchObject({
      path: "/responses",
      piApi: "openai-responses",
      auth: "bearer",
    });
    expect(resolveModelDialect("/messages")).toMatchObject({
      path: "/messages",
      piApi: "anthropic-messages",
      auth: "x-api-key",
    });
    expect(MODEL_DIALECTS.map((d) => d.path)).toEqual(["/chat/completions", "/responses", "/messages"]);
    expect(supportedDialectPaths()).toBe("/chat/completions, /responses, /messages");
  });

  test("legacy Pi dialect tokens remain accepted and normalize to paths", () => {
    expect(modelDialectPath("openai-completions")).toBe("/chat/completions");
    expect(modelDialectPath("openai-responses")).toBe("/responses");
    expect(modelDialectPath("anthropic-messages")).toBe("/messages");
    expect(modelDialectPiApi("openai-completions")).toBe("openai-completions");
    expect(modelDialectPiApi("/responses")).toBe("openai-responses");
    expect(resolveModelDialect(" /CHAT/COMPLETIONS/ ")).toMatchObject({ path: "/chat/completions" });
  });

  test("unknown dialects fail resolution but stay visible as raw values", () => {
    expect(resolveModelDialect("/unknown")).toBeNull();
    expect(resolveModelDialect("some-future-api")).toBeNull();
    expect(resolveModelDialect(undefined)).toBeNull();
    expect(modelDialectPath("some-future-api")).toBe("some-future-api");
    expect(modelDialectPiApi("/unknown")).toBeNull();
  });
});
