// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/entrypoints/vscode/webview/lib/markdown.js";

/**
 * 渲染器的轻量测试：只断言关键结构/安全属性，不耦合完整 HTML 字符串，
 * 避免 marked 升级时因无关空白/属性顺序而脆裂。
 */
describe("renderMarkdown", () => {
  it("渲染 GFM 表格（表头/行/单元格）", () => {
    const html = renderMarkdown(
      "| a | b |\n| --- | --- |\n| 1 | 2 |",
    );
    expect(html).toContain("<table>");
    expect(html).toContain("<th>a</th>");
    expect(html).toContain("<td>1</td>");
  });

  it("渲染删除线", () => {
    expect(renderMarkdown("~~removed~~")).toContain("<del>removed</del>");
  });

  it("识别 __bold__ 和 _italic_ 行内强调", () => {
    const html = renderMarkdown("__b__ and _i_");
    expect(html).toContain("<strong>b</strong>");
    expect(html).toContain("<em>i</em>");
  });

  it("渲染嵌套列表", () => {
    const html = renderMarkdown("- a\n  - nested\n- b");
    // 外层 <ul> 内嵌一个 <ul><li>nested</li></ul>
    expect(html).toContain("<ul>");
    expect(html).toContain("nested");
    expect((html.match(/<ul>/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it("代码块用 highlight.js 加语言类并做语法高亮 token 包裹", () => {
    const html = renderMarkdown("```ts\nconst x: number = 1;\n```");
    expect(html).toContain("hljs");
    expect(html).toContain("language-ts");
    // 已知 token：const 是 keyword，应被包成带 class 的 span。
    expect(html).toContain("hljs-keyword");
  });

  it("未知语言的代码块降级为转义纯文本，不自动猜测语言", () => {
    const html = renderMarkdown("```totally-made-up\nconst <x> = 1;\n```");
    expect(html).toContain("language-totally-made-up");
    // <x> 被转义，不出现原始标签。
    expect(html).toContain("&lt;x&gt;");
    expect(html).not.toContain("<x>");
  });

  it("行内代码转义 HTML", () => {
    const html = renderMarkdown("use `<img src=x onerror=alert(1)>` here");
    // 尖括号被转义，不产生真实的 <img> 元素（"onerror" 作为代码文本原样保留是无害的）。
    expect(html).toContain("<code>");
    expect(html).toContain("&lt;img");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
  });

  it("剥离脚本与事件处理器（XSS 防护）", () => {
    const html = renderMarkdown(
      "<script>alert(1)</script><img src=x onerror=alert(1)>",
    );
    expect(html).not.toContain("<script");
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("alert(1)");
  });

  it("javascript: URL 链接不产生可点击的危险 href", () => {
    const html = renderMarkdown("[click](javascript:alert(1))");
    expect(html).not.toContain("javascript:");
  });

  it("安全外链带 target=_blank + noopener", () => {
    const html = renderMarkdown("[example](https://example.com)");
    expect(html).toContain('target="_blank"');
    expect(html).toContain("noopener");
  });

  it("GFM 任务列表渲染为禁用复选框，且不允许其他类型 input", () => {
    const html = renderMarkdown("- [x] done\n- [ ] todo");
    expect(html).toContain('type="checkbox"');
    expect(html).toContain("disabled");
    expect(html).toContain("checked");
    // 不应出现文本输入框之类。
    expect(html).not.toContain('type="text"');
  });

  it("非 markdown 的原始 HTML 被消毒而非原样放行", () => {
    const html = renderMarkdown("<b onclick='x()'>hi</b><iframe src=//evil></iframe>");
    // <b> 本身可能被放行（无危害），但事件处理器/iframe 必须剥离。
    expect(html).not.toContain("onclick");
    expect(html).not.toContain("<iframe");
  });
});
