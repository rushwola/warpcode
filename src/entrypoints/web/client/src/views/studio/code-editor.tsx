/**
 * CodeMirror 6 封装（β3 spec §8.1/§8.2）。
 *
 * 关键纪律：EditorView 是非序列化编辑器对象，只活在本组件的 useRef 里，
 * 永不进任何 store/reducer；文字真相在 StudioDraftStore（纯字符串），CM 按 effect
 * 与之单向同步——用户击键经 updateListener 上送 editDoc，外部变更（冲突裁决、
 * 磁盘刷新）经 content effect 比对后 dispatch，比对不一致才写入，杜绝回环。
 *
 * 组件按 doc.key  remount（见 studio-view 的 key 属性）：每个被打开文件持有独立的
 * 编辑器实例，切走即销毁、切回按草稿重建。β3 不承诺跨 tab 的 undo 历史保留，
 * 草稿文字本身在 draft store 里不丢，这是 spec §10.1 开放问题 3 留给 dogfood 的面。
 *
 * 依赖面只用 package.json 显式声明的三个 CM 包（codemirror 元包 / lang-javascript /
 * lint），不直引其传递依赖；TS/JS 类文件挂 typescript 模式语言包，其余扩展名
 * （json/css/md）纯文本编辑——lang-javascript 6.2 已移除 json 导出，不为此新加依赖。
 */
import { useEffect, useRef } from "react";
import { basicSetup, EditorView } from "codemirror";
import { javascript } from "@codemirror/lang-javascript";
import { forceLinting, linter, lintGutter } from "@codemirror/lint";
import type { Diagnostic as LintDiagnostic } from "@codemirror/lint";
import type { BuildDiagnostic } from "../../lib/contract.js";
import type { StudioDoc } from "../../lib/studio-draft-store.js";
import styles from "./studio-view.module.css";

/** 构建面板跳位请求：nonce 单调，同点位重复点击也能重新触发 effect。 */
export interface EditorJump {
  line: number;
  column: number;
  nonce: number;
}

export interface CodeEditorProps {
  doc: StudioDoc;
  /** 当前插件最近一次构建的全部诊断；组件内按文件路径过滤。 */
  diagnostics: BuildDiagnostic[];
  jump: EditorJump | null;
  onEdit: (content: string) => void;
}

/** 走 TS 语言包的扩展名集合；其余文件纯文本（见文件头注释的依赖面说明）。 */
const SCRIPT_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);

function isScriptPath(path: string): boolean {
  const dot = path.lastIndexOf(".");
  return dot >= 0 && SCRIPT_EXTENSIONS.has(path.slice(dot).toLowerCase());
}

/**
 * 把 esbuild 1-based 行/列诊断转成 CM 0-based 文档区间。
 * 越界行号夹取到合法行，列夹到行尾，保证坏诊断永不抛异常打断编辑。
 */
function toLintDiagnostics(
  view: EditorView,
  buildDiagnostics: BuildDiagnostic[],
  filePath: string,
): LintDiagnostic[] {
  const result: LintDiagnostic[] = [];
  const cmDoc = view.state.doc;
  for (const diagnostic of buildDiagnostics) {
    if (diagnostic.file !== filePath) continue;
    const lineNumber = Math.min(Math.max(diagnostic.line, 1), cmDoc.lines);
    const line = cmDoc.line(lineNumber);
    const columnOffset = Math.min(Math.max(diagnostic.column - 1, 0), line.length);
    const from = line.from + columnOffset;
    const to = Math.min(from + (diagnostic.length ?? 1), line.to);
    result.push({
      from,
      // length 为 0 或越界时至少占一个字符，CM 不接受零宽度 lint 区间。
      to: Math.max(to, from + 1),
      severity: "error",
      message: diagnostic.text,
    });
  }
  return result;
}

export function CodeEditor({ doc, diagnostics, jump, onEdit }: CodeEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  /**
   * 诊断与编辑回调经 ref 喂给挂载期建好的扩展闭包：扩展数组只在构造时存在一次，
   * 直接闭包 props 会钉住首帧值；ref 让 linter/updateListener 永远读到最新输入。
   */
  const diagnosticsRef = useRef(diagnostics);
  diagnosticsRef.current = diagnostics;
  const onEditRef = useRef(onEdit);
  onEditRef.current = onEdit;
  const jumpNonceSeen = useRef(0);

  // 挂载期构造一次编辑器；remount 由父组件的 key 触发，cleanup 对称销毁。
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const view = new EditorView({
      doc: doc.content,
      parent: host,
      extensions: [
        basicSetup,
        ...(isScriptPath(doc.path) ? [javascript({ typescript: true })] : []),
        lintGutter(),
        // linter 闭包只读 ref：新构建结果到达后经 forceLinting 立即重算，无需重建视图。
        linter((candidate) =>
          toLintDiagnostics(candidate, diagnosticsRef.current, doc.path),
        ),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            onEditRef.current(update.state.doc.toString());
          }
        }),
      ],
    });
    viewRef.current = view;
    forceLinting(view);
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // 只在挂载期跑：doc 身份切换由 key remount 承载，content 同步交给下一个 effect。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 外部文字变更（冲突裁决/磁盘刷新/保存基线提升）：与当前 CM 文档不同才整体替换，
  // 用户击键上送后 content 也会变，但字符串相等，effect 空转，不会移动光标。
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (view.state.doc.toString() !== doc.content) {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: doc.content },
      });
    }
    forceLinting(view);
  }, [doc.content]);

  // 构建面板跳位：行/列夹取后定位选区并滚动到可视区，data-* 留作冒烟与 DevTools 证据。
  useEffect(() => {
    if (!jump || jump.nonce === jumpNonceSeen.current) return;
    jumpNonceSeen.current = jump.nonce;
    const view = viewRef.current;
    const host = hostRef.current;
    if (!view || !host) return;
    const cmDoc = view.state.doc;
    const lineNumber = Math.min(Math.max(jump.line, 1), cmDoc.lines);
    const line = cmDoc.line(lineNumber);
    const position = line.from + Math.min(Math.max(jump.column - 1, 0), line.length);
    view.dispatch({ selection: { anchor: position }, scrollIntoView: true });
    host.dataset.jumpLine = String(jump.line);
    host.dataset.jumpColumn = String(jump.column);
  }, [jump]);

  return <div ref={hostRef} className={styles.editorHost} data-testid="code-editor-host" />;
}
