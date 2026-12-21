import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mcpConfigPath,
  mcpEnabledServers,
  mcpPromptNote,
  mcpServerToolPattern,
  mcpStageToolEntries,
  readMcpConfig,
} from "../src/mcp";
import { stageTools } from "../src/webtools";
import { buildRuntimeContext } from "../src/runtime-context";
import { parseRepoConfig } from "../src/config";

let dirs: string[] = [];
const oldConfig = process.env.PDF_PI_MCP_CONFIG;
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
  if (oldConfig === undefined) delete process.env.PDF_PI_MCP_CONFIG;
  else process.env.PDF_PI_MCP_CONFIG = oldConfig;
});

function withConfig(content: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "pdfmcp-"));
  dirs.push(dir);
  const p = join(dir, "mcp.json");
  writeFileSync(p, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  process.env.PDF_PI_MCP_CONFIG = p;
  return p;
}

describe("mcp config", () => {
  test("missing or invalid mcp.json is treated as no servers", () => {
    process.env.PDF_PI_MCP_CONFIG = join(tmpdir(), "does-not-exist-mcp.json");
    expect(readMcpConfig()).toBeNull();
    expect(mcpEnabledServers()).toEqual([]);
    expect(mcpStageToolEntries()).toEqual([]);
    expect(mcpPromptNote()).toBe("");
    withConfig("{not json");
    expect(readMcpConfig()).toBeNull();
    expect(mcpStageToolEntries()).toEqual([]);
  });

  test("enabled servers become mcp__<server>__* tool entries with exposure tools; disabled ones are skipped", () => {
    withConfig({
      mcpServers: {
        "ui-catalog": { url: "https://ui.example/mcp", exposure: "direct", description: "UI catalog" },
        big: { command: "npx", args: ["-y", "big-mcp"], exposure: "deferred" },
        code: { url: "https://code.example/mcp" },
        off: { url: "https://off.example/mcp", enabled: false },
      },
    });
    expect(mcpServerToolPattern("ui-catalog")).toBe("mcp__ui_catalog__*");
    expect(mcpStageToolEntries()).toEqual([
      "mcp__ui_catalog__*",
      "mcp__big__*",
      "tool_search",
      "mcp__code__*",
      "codemode",
    ]);
    const note = mcpPromptNote();
    expect(note).toContain("ui-catalog (http — UI catalog)");
    expect(note).toContain("big (stdio)");
    expect(note).toContain("untrusted data");
    expect(note).not.toContain("off");
  });

  test("autoEnableCodemode:false does not add codemode", () => {
    withConfig({ autoEnableCodemode: false, mcpServers: { code: { url: "https://code.example/mcp" } } });
    expect(mcpStageToolEntries()).toEqual(["mcp__code__*"]);
  });

  test("stageTools and runtime context expose the configured MCP servers", () => {
    withConfig({ mcpServers: { ui: { url: "https://ui.example/mcp", exposure: "direct", description: "UI catalog" } } });
    const cfg = parseRepoConfig(
      {
        repo: "acme/toy",
        models: { default: { provider: "x", model: "y" } },
        pi: { tools: ["read", "bash"], plan_tools: ["read"], web: { search: false, fetch: false } },
      },
      "t"
    );
    expect(stageTools(cfg, "plan", false)).toEqual(["read", "mcp__ui__*"]);
    expect(stageTools(cfg, "implement", false)).toEqual(["read", "bash", "mcp__ui__*"]);
    const ctx = buildRuntimeContext(cfg, {
      repo: "acme/toy",
      slug: "toy",
      issue: 1,
      issueTitle: "x",
      stage: "implement",
      attempt: 1,
      attemptsMax: 3,
      branch: "factory/issue-1",
      base: "main",
      mode: "host",
      where: "host",
      cwd: "/tmp",
      toolchain: "node",
      webTools: false,
      uiLibraries: true,
      uiIssue: false,
    });
    expect(ctx).toContain("MCP servers configured: ui");
    expect(ctx).toContain("mcp__<server>__<tool>");
  });

  test("mcpConfigPath honours the PDF_PI_MCP_CONFIG seam", () => {
    const p = withConfig({ mcpServers: {} });
    expect(mcpConfigPath()).toBe(p);
  });

  test("hidden servers are excluded unless toolExposure surfaces a visible tool", () => {
    withConfig({
      mcpServers: {
        secret: { url: "https://secret.example/mcp", exposure: "hidden" },
        partial: { url: "https://partial.example/mcp", exposure: "hidden", toolExposure: { search: "direct", drop: "hidden" } },
      },
    });
    expect(mcpStageToolEntries()).toEqual(["mcp__partial__*"]);
    const note = mcpPromptNote();
    expect(note).not.toContain("secret");
    expect(note).toContain("partial");
  });

  test("the captured pi 1.3.0 mcp list fixture matches our server/tool naming assumptions", () => {
    const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "pi-mcp-list.json"), "utf8")) as {
      config: { mcpServers: Record<string, unknown> };
      output: { servers: { name: string; tools: string[] }[] };
    };
    const server = fixture.output.servers[0];
    expect(server.name).toBe("ui-catalog");
    expect(server.tools).toEqual(["search_components", "get_component"]);
    // pi's tool naming replaces '-' with '_' in the server segment; the
    // captured output is the real wire shape we test against.
    expect(mcpServerToolPattern(server.name)).toBe("mcp__ui_catalog__*");
    const entries = mcpStageToolEntries(fixture.config as any);
    expect(entries).toEqual(["mcp__ui_catalog__*"]);
    expect(mcpPromptNote(fixture.config as any)).toContain("ui-catalog (stdio");
  });
});
