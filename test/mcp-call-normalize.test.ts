import { describe, expect, it } from "vitest";

import { normalizeToolCallResult } from "../src/mcp/call/tool.js";
import type { McpCallToolResult } from "../src/mcp/types.js";

describe("normalizeToolCallResult", () => {
  it("拼接多个 text block，包 untrusted 边界", () => {
    const result: McpCallToolResult = {
      content: [
        { type: "text", text: "first result" },
        { type: "text", text: "second result" },
      ],
    };
    const out = normalizeToolCallResult(result, "github");
    expect(out.content).toContain("first result");
    expect(out.content).toContain("second result");
    expect(out.content).toContain("begin untrusted MCP content");
    expect(out.content).toContain('"github"');
    expect(out.isError).toBeFalsy();
  });

  it("isError:true 映射到 ToolResult.isError", () => {
    const out = normalizeToolCallResult(
      { content: [{ type: "text", text: "boom" }], isError: true },
      "s",
    );
    expect(out.isError).toBe(true);
  });

  it("image block 转为占位，不回灌 base64", () => {
    const b64 = "QUFB".repeat(50); // ~150 chars base64
    const out = normalizeToolCallResult(
      { content: [{ type: "image", mimeType: "image/png", data: b64 }] },
      "s",
    );
    expect(out.content).toContain("[MCP image: image/png");
    expect(out.content).toContain("not shown");
    expect(out.content).not.toContain(b64);
  });

  it("resource text block 提取文本并引用 URI", () => {
    const out = normalizeToolCallResult({
      content: [{
        type: "resource",
        resource: { uri: "file:///a.txt", mimeType: "text/plain", text: "hello resource" },
      }],
    }, "s");
    expect(out.content).toContain("file:///a.txt");
    expect(out.content).toContain("hello resource");
  });

  it("resource blob 不内联 base64，只给字节摘要", () => {
    const b64 = "AAAA";
    const out = normalizeToolCallResult({
      content: [{ type: "resource", resource: { uri: "file:///a.bin", blob: b64 } }],
    }, "s");
    expect(out.content).toContain("binary resource");
    expect(out.content).not.toContain(b64.repeat(2));
  });

  it("空 content 给出明确提示", () => {
    const out = normalizeToolCallResult({ content: [] }, "s");
    expect(out.content).toContain("no content");
  });

  it("未知 block 类型不臆测内容，只报告类型", () => {
    const out = normalizeToolCallResult({
      content: [{ type: "audio", data: "xyz" } as unknown as never],
    }, "s");
    expect(out.content).toContain('unsupported type "audio"');
    expect(out.content).not.toContain("xyz");
  });

  it("文本经 secret 打码（不回灌密钥）", () => {
    const secret = "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA";
    const out = normalizeToolCallResult(
      { content: [{ type: "text", text: `token is ${secret}` }] },
      "s",
    );
    expect(out.content).not.toContain(secret);
  });

  it("超长文本被截断", () => {
    const big = "x".repeat(50_000);
    const out = normalizeToolCallResult(
      { content: [{ type: "text", text: big }] },
      "s",
    );
    expect(out.content.length).toBeLessThan(big.length);
    expect(out.content).toContain("truncated");
  });
});
