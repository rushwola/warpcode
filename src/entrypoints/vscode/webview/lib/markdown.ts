/**
 * Markdown 渲染器（assistant 消息用）。
 *
 * 历史：v0.18 用一个 ~150 行手写的逐行 parser，零依赖但不支持 GFM 表格、删除线、
 * 嵌套列表，且 __bold__/_italic_ 不识别。v1.0 换成 marked + DOMPurify + highlight.js：
 *
 * - marked（GFM）正确解析 CommonMark + 表格/删除线/任务列表/嵌套结构；
 * - highlight.js 只注册程序员聊天里常见的十几种语言（core 按需注册，避免把 190+
 *   种语言全打进 webview bundle）；未知语言降级为转义纯文本，不做危险的自动猜测；
 * - DOMPurify 消毒——模型输出是不可信数据（prompt injection 可产出 <img onerror>
 *   等），marked 默认放行原始 HTML，必须经白名单消毒后才能注入 DOM；
 * - 外链统一加 target=_blank + rel=noopener。
 *
 * 代码高亮的配色不在此处引入整份 highlight.js 主题 CSS（那会写死颜色、不适配 VSCode
 * 明暗主题），而是在 provider 的内联样式里把 .hljs-* token 类映射到 VSCode 主题变量。
 */
import { Marked } from "marked";
import { markedHighlight } from "marked-highlight";
import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/core";

// 按需注册常见语言；别名（ts/jsx/sh/yml…）一并挂上，让模型常用的围栏标注都能命中。
import typescript from "highlight.js/lib/languages/typescript";
import javascript from "highlight.js/lib/languages/javascript";
import python from "highlight.js/lib/languages/python";
import bash from "highlight.js/lib/languages/bash";
import json from "highlight.js/lib/languages/json";
import yaml from "highlight.js/lib/languages/yaml";
import go from "highlight.js/lib/languages/go";
import rust from "highlight.js/lib/languages/rust";
import cssLang from "highlight.js/lib/languages/css";
import xml from "highlight.js/lib/languages/xml";
import markdownLang from "highlight.js/lib/languages/markdown";
import sql from "highlight.js/lib/languages/sql";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import ini from "highlight.js/lib/languages/ini";
import plaintext from "highlight.js/lib/languages/plaintext";

hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("python", python);
hljs.registerLanguage("bash", bash);
hljs.registerLanguage("json", json);
hljs.registerLanguage("yaml", yaml);
hljs.registerLanguage("go", go);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("css", cssLang);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("markdown", markdownLang);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("diff", diff);
hljs.registerLanguage("dockerfile", dockerfile);
hljs.registerLanguage("ini", ini);
hljs.registerLanguage("plaintext", plaintext);
// 常用别名。
hljs.registerAliases(["ts", "tsx"], { languageName: "typescript" });
hljs.registerAliases(["js", "jsx", "mjs", "cjs"], { languageName: "javascript" });
hljs.registerAliases(["py", "pyi"], { languageName: "python" });
hljs.registerAliases(["sh", "shell", "zsh"], { languageName: "bash" });
hljs.registerAliases(["yml"], { languageName: "yaml" });
hljs.registerAliases(["html", "svg", "vue"], { languageName: "xml" });
hljs.registerAliases(["text", "txt"], { languageName: "plaintext" });

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// 单例 Marked：GFM 开启（表格/删除线/任务列表/URL 自动链接），breaks 关闭
// （聊天里的单个换行不应变成 <br>，保持 CommonMark 段落语义）。
const marked = new Marked(
  markedHighlight({
    // 异步未启用；highlight 同步返回高亮后的 HTML 字符串。
    highlight(code, lang) {
      const language = lang && hljs.getLanguage(lang) ? lang : "";
      if (language) {
        try {
          return hljs.highlight(code, { language }).value;
        } catch {
          // 单个语言高亮异常不应让整条消息渲染失败，降级为转义纯文本。
          return escapeHtml(code);
        }
      }
      // 未知/空语言：不自动猜测语言（误判会让代码更难读），转义后原样展示。
      return escapeHtml(code);
    },
  }),
);
marked.setOptions({ gfm: true, breaks: false });

// afterSanitizeAttributes：外链安全 + 任务列表复选框收口。
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  const tag = (node as Element).tagName;
  if (tag === "A") {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
    return;
  }
  // GFM 任务列表的 <input>：只允许 disabled 的复选框，去掉任何 name/value/表单属性，
  // 非 checkbox 的 input 直接移除（模型输出不可信，不能让它注入文本框/提交按钮）。
  if (tag === "INPUT") {
    if (node.getAttribute("type")?.toLowerCase() !== "checkbox") {
      node.remove();
      return;
    }
    node.setAttribute("type", "checkbox");
    node.setAttribute("disabled", "");
    node.removeAttribute("name");
    node.removeAttribute("value");
  }
});

/**
 * 把一段 markdown 渲染成已消毒、可直接注入 DOM 的 HTML 字符串。
 *
 * 调用方（Chat.tsx）用 dangerouslySetInnerHTML 注入——这里的 DOMPurify 消毒
 * 是安全边界：只放行白名单标签/属性，剥离 <script>/事件处理器/危险 URL 协议。
 */
export function renderMarkdown(src: string): string {
  // marked 同步 parse：markedHighlight 未开 async，这里返回 string。
  const raw = marked.parse(src ?? "", { async: false }) as string;
  return DOMPurify.sanitize(raw, {
    // 允许代码高亮生成的 class、围栏语言标记、表格对齐、任务列表复选框等。
    ADD_ATTR: ["target", "rel", "class", "align", "checked", "disabled"],
    // GFM 任务列表需要 <input type="checkbox">（DOMPurify 默认剥离 input）。
    // 只放行复选框这一种 input，且强制 disabled + 去掉 value/on* 等，确保不可交互、无脚本。
    ADD_TAGS: ["input"],
  });
}
