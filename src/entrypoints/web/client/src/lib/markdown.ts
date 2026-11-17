/**
 * Markdown 薄包装（β2 M3）。
 *
 * v1 webview 的 markdown.ts 跨不了边界规则五 b（client 不许跨边界引用 v1 模块），
 * 这里按 β2 最小壳重新做：marked 解析 GFM、DOMPurify 白名单消毒后才允许进 DOM。
 * 模型输出是不可信数据——prompt injection 可产出 <img onerror>、<a href=javascript:>，
 * marked 默认放行原始 HTML，消毒是硬安全边界而非样式选择，故本模块没有"关闭消毒"开关。
 * 代码高亮（highlight.js 按需注册）留待 β3 插件 UI 阶段，β2 保持裸 code 块。
 */
import { Marked } from "marked";
import DOMPurify from "dompurify";

const marked = new Marked({ gfm: true, breaks: false, async: false });

/** 单例 hook：所有外链新窗口打开并切断 window.opener，站内锚点不特殊处理。 */
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    const href = node.getAttribute("href") ?? "";
    if (/^https?:/i.test(href)) {
      node.setAttribute("target", "_blank");
      node.setAttribute("rel", "noopener noreferrer");
    }
  }
});

/**
 * 渲染不可信 Markdown 为消毒后的 HTML 字符串。
 * marked.parse 在 async:false 下同步返回 string；异常输入降级为转义纯文本，不抛进组件。
 */
export function renderMarkdown(input: string): string {
  try {
    const raw = marked.parse(input) as string;
    return DOMPurify.sanitize(raw, { USE_PROFILES: { html: true } });
  } catch {
    // 解析器理论上不抛（容错语法），兜底保证一条坏消息不炸整个对话面。
    return DOMPurify.sanitize(input, { USE_PROFILES: { html: true } });
  }
}
