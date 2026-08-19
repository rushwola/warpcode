/**
 * DiagnosticsPanel — 解析 edit_file/write_file 工具结果里寄生的 `<diagnostics>` 块
 * （spec §6.4 / §11.2），渲染成可折叠、可点击跳转的错误面板。
 *
 * 注入文本形如：
 *   <diagnostics file="src/user.ts">
 *   ERROR [12:4] (typescript) Cannot find name 'x'.
 *   ERROR [18:10] Type 'string' is not assignable...
 *   ... and 3 more
 *   </diagnostics>
 *
 * 该文本同时回灌给模型（完整块始终在上下文里）；UI 折叠只影响显示，不影响注入。
 * 无诊断块时整块不渲染。
 */
import { h, type ComponentChildren } from "preact";
import { useMemo, useState } from "preact/hooks";
import { vscode as getApi } from "../lib/vscode.js";

const api = getApi();

type Diag = { line: number; col: number; source?: string; message: string };
type Block = { file: string; diagnostics: Diag[]; more: number };

/** 从工具输出文本中抽出所有 <diagnostics> 块；解析失败的行被忽略（LSP 内容是不可信数据）。 */
export function parseDiagnostics(output: string): Block[] {
  const blocks: Block[] = [];
  const re = /<diagnostics\s+file="([^"]*)">([\s\S]*?)<\/diagnostics>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(output)) !== null) {
    const file = m[1] ?? "";
    const body = m[2] ?? "";
    const diagnostics: Diag[] = [];
    let more = 0;
    for (const raw of body.split("\n")) {
      const line = raw.trim();
      if (!line) continue;
      const moreMatch = line.match(/^\.\.\.\s+and\s+(\d+)\s+more/i);
      if (moreMatch) {
        more = Number(moreMatch[1]) || 0;
        continue;
      }
      // ERROR [line:col] (source)? message
      const dm = line.match(/^ERROR\s+\[(\d+):(\d+)\](?:\s+\(([^)]*)\))?\s*(.*)$/);
      if (!dm) continue;
      diagnostics.push({
        line: Number(dm[1]),
        col: Number(dm[2]),
        source: dm[3] || undefined,
        message: (dm[4] ?? "").trim(),
      });
    }
    blocks.push({ file, diagnostics, more });
  }
  return blocks;
}

/** 把含 <diagnostics> 块的文本拆成"普通文本段"与"块"，用于在结果区混合渲染。 */
export function splitDiagnostics(output: string): { text: string; blocks: Block[] } {
  const blocks = parseDiagnostics(output);
  if (blocks.length === 0) return { text: output, blocks };
  // 去掉注入块后展示剩余内容（diff 摘要等）。块之间/前后的文本保留。
  const text = output.replace(/<diagnostics\s+file="[^"]*">[\s\S]*?<\/diagnostics>\n?/g, "").trimEnd();
  return { text, blocks };
}

export function DiagnosticsBlock({ block, defaultOpen = true }: { block: Block; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const total = block.diagnostics.length + block.more;

  const jump = (e: Event, diag: Diag) => {
    e.stopPropagation();
    // LSP 行列是 1-based；open_file 的 line 也是 1-based（host 转 Range 时用）。
    api.postMessage({ type: "open_file", path: block.file, line: diag.line });
  };

  return h("div", { class: "diag-block" }, [
    h("div", {
      key: "head",
      class: "diag-head",
      onClick: () => setOpen(!open),
      title: block.file,
    }, [
      h("span", { class: "diag-icon" }, "✗"),
      h("span", { class: "diag-summary" }, `${total} error${total === 1 ? "" : "s"}`),
      h("span", { class: "diag-file" }, block.file),
      h("span", { class: "diag-toggle" }, open ? "▾" : "▸"),
    ]),
    open
      ? h("ul", { key: "list", class: "diag-list" },
          (() => {
            const rows: ComponentChildren[] = block.diagnostics.map((d, i) =>
              h("li", { key: i, class: "diag-item", onClick: (e: Event) => jump(e, d) }, [
                h("span", { key: "loc", class: "diag-loc" }, `[${d.line}:${d.col}]`),
                d.source ? h("span", { key: "src", class: "diag-source" }, `(${d.source})`) : null,
                h("span", { key: "msg", class: "diag-msg" }, d.message),
              ]),
            );
            if (block.more > 0) {
              rows.push(h("li", { key: "more", class: "diag-more" }, `… and ${block.more} more`));
            }
            return rows;
          })(),
        )
      : null,
  ]);
}

/** 便捷 hook：在 ToolCard 里用一次即可拿到分段结果。 */
export function useDiagnostics(output: string | undefined) {
  return useMemo(() => splitDiagnostics(output ?? ""), [output]);
}
