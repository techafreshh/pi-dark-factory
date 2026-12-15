import { afterEach, describe, expect, test } from "bun:test";
import { resolveProviderApiKey } from "../src/modelchat";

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
