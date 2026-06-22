import { afterEach, describe, expect, it, vi } from "vitest";

import type { LlmToolCallContent } from "../src/llm/provider.js";
import { DEFAULT_PERMISSION_POLICY } from "../src/permissions/default-policy.js";
import { PermissionGate } from "../src/permissions/gate.js";
import { ToolExecutor } from "../src/tools/executor.js";
import { MAX_WEB_SEARCH_RESULTS } from "../src/tools/limits.js";
import { ToolRegistry } from "../src/tools/registry.js";
import type { ToolDefinition, ToolExecutionContext } from "../src/tools/types.js";
import { htmlToText, sanitize, webFetchTool } from "../src/tools/web-fetch.js";
import { createWebSearchTool } from "../src/tools/web-search.js";
import { createWorkspace } from "../src/workspace/workspace.js";
import { ReadTracker } from "../src/tools/read-tracker.js";
import type { SearchProvider, SearchResult } from "../src/web/search-provider.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("web_search", () => {
  it("returns formatted candidate sources", async () => {
    const provider = stubSearchProvider([
      { title: "Vitest CLI", url: "https://vitest.dev/guide/cli", snippet: "run a single file" },
    ]);
    const executor = createExecutor(createWebSearchTool(provider));

    const result = await executor.execute(
      createToolCall("web_search", { query: "vitest run single file" }),
      createToolContext(),
    );

    expect(result.isError).toBeUndefined();
    expect(result.content).toContain("Vitest CLI");
    expect(result.content).toContain("https://vitest.dev/guide/cli");
    expect(result.metadata).toMatchObject({ query: "vitest run single file", sourceCount: 1, truncated: false });
  });

  it("rejects an empty query", async () => {
    const provider = stubSearchProvider([]);
    const executor = createExecutor(createWebSearchTool(provider));

    await expect(
      executor.execute(createToolCall("web_search", { query: "   " }), createToolContext()),
    ).resolves.toMatchObject({
      isError: true,
      content: "web_search requires a non-empty string query.",
    });
  });

  it("truncates results beyond the limit", async () => {
    const many: SearchResult[] = Array.from({ length: MAX_WEB_SEARCH_RESULTS + 3 }, (_unused, index) => ({
      title: `Result ${index}`,
      url: `https://example.com/${index}`,
      snippet: "snippet",
    }));
    const provider = stubSearchProvider(many);
    const executor = createExecutor(createWebSearchTool(provider));

    const result = await executor.execute(
      createToolCall("web_search", { query: "anything" }),
      createToolContext(),
    );

    expect(result.metadata).toMatchObject({ sourceCount: MAX_WEB_SEARCH_RESULTS, truncated: true });
    expect(result.content).toContain("truncated");
  });

  it("does not search when the user rejects", async () => {
    const search = vi.fn(async () => [] as SearchResult[]);
    const provider: SearchProvider = { id: "tavily", search };
    const executor = createExecutor(createWebSearchTool(provider));

    const result = await executor.execute(
      createToolCall("web_search", { query: "anything" }),
      createToolContext(false),
    );

    expect(result.isError).toBe(true);
    expect(search).not.toHaveBeenCalled();
  });
});

describe("web_fetch", () => {
  it("fetches HTML and returns wrapped untrusted text", async () => {
    stubFetch(
      htmlResponse("<html><body><h1>Title</h1><p>Hello world</p><script>evil()</script></body></html>"),
    );
    const executor = createExecutor(webFetchTool);

    const result = await executor.execute(
      createToolCall("web_fetch", { url: "https://example.com/doc" }),
      createToolContext(),
    );

    expect(result.isError).toBeUndefined();
    expect(result.content).toContain("untrusted web content");
    expect(result.content).toContain("Hello world");
    expect(result.content).not.toContain("evil()"); // script content stripped
    expect(result.metadata).toMatchObject({ url: "https://example.com/doc", truncated: false });
  });

  it("returns a not-supported message for binary content", async () => {
    stubFetch(
      new Response("%PDF-1.4 ...", { status: 200, headers: { "content-type": "application/pdf" } }),
    );
    const executor = createExecutor(webFetchTool);

    const result = await executor.execute(
      createToolCall("web_fetch", { url: "https://example.com/file.pdf" }),
      createToolContext(),
    );

    expect(result.content).toContain("Unsupported binary content");
    expect(result.metadata).toMatchObject({ binary: true });
  });

  it("returns redirect info instead of following cross-site redirects", async () => {
    stubFetch(
      new Response(null, { status: 302, headers: { location: "https://other.com/x" } }),
    );
    const executor = createExecutor(webFetchTool);

    const result = await executor.execute(
      createToolCall("web_fetch", { url: "https://example.com/go" }),
      createToolContext(),
    );

    expect(result.content).toContain("redirected to: https://other.com/x");
    expect(result.metadata).toMatchObject({ redirectedTo: "https://other.com/x" });
  });

  it("rejects URLs with embedded credentials", async () => {
    const executor = createExecutor(webFetchTool);

    await expect(
      executor.execute(createToolCall("web_fetch", { url: "https://user:pass@example.com" }), createToolContext()),
    ).resolves.toMatchObject({
      isError: true,
      content: "web_fetch does not allow URLs with embedded credentials.",
    });
  });

  it("does not fetch when the user rejects", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const executor = createExecutor(webFetchTool);

    const result = await executor.execute(
      createToolCall("web_fetch", { url: "https://example.com" }),
      createToolContext(false),
    );

    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("htmlToText", () => {
  it("strips tags, scripts and styles", () => {
    const text = htmlToText("<style>x{}</style><div>Hi <b>there</b></div><script>bad()</script>");
    expect(text).toContain("Hi");
    expect(text).toContain("there");
    expect(text).not.toContain("x{}");
    expect(text).not.toContain("bad()");
    expect(text).not.toContain("<");
  });
});

describe("sanitize", () => {
  it("removes zero-width and directional characters and normalizes", () => {
    // a + 零宽空格(U+200B) + b + 方向标记(U+202E) + c + BOM(U+FEFF)
    const dirty = "a\u200Bb\u202Ec\uFEFF";
    const clean = sanitize(dirty);
    expect(clean).toBe("abc");
  });

  it("normalizes full-width variants to standard characters", () => {
    expect(sanitize("ＡＢＣ")).toBe("ABC"); // 全角 ＡＢＣ → ABC
  });
});

function createExecutor(tool: ToolDefinition): ToolExecutor {
  const registry = new ToolRegistry();
  registry.register(tool);
  return new ToolExecutor(registry, new PermissionGate(DEFAULT_PERMISSION_POLICY));
}

function createToolContext(approved = true): ToolExecutionContext {
  return {
    businessContext: {
      workspace: createWorkspace(process.cwd()),
      readTracker: new ReadTracker(),
    },
    async requestPermission() {
      return { status: approved ? ("approved" as const) : ("rejected" as const) };
    },
  };
}

function createToolCall(name: string, input: unknown): LlmToolCallContent {
  return { type: "tool_call", id: "call_1", name, input };
}

function stubSearchProvider(results: SearchResult[]): SearchProvider {
  return {
    id: "tavily",
    async search() {
      return results;
    },
  };
}

function stubFetch(response: Response): void {
  vi.stubGlobal("fetch", vi.fn(async () => response));
}

function htmlResponse(html: string): Response {
  return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
}
