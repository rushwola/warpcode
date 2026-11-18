/**
 * 构建面板（spec §8.1）：读 ClientState.buildResults 的纯展示组件。
 *
 * 数据源是 reducer 折叠表而非等待者回程——环回放/刷新后面板仍有诊断可显，
 * 发指令的组件同时拿到本次回程用于释放 flight 态，两份消费各司其职。
 * 诊断按 target（host/client）分组，file 为空字符串的条目归外部依赖组、
 * 不可跳位（esbuild 对 node_modules 深层错误不给插件内点位，spec §10.1.5）。
 * 空态必须明示"不做类型检查"：esbuild 只转译，避免用户把绿条误当成 tsc 通过。
 */
import { useStore } from "../../store-context.js";
import { useClientState } from "../../lib/use-store.js";
import type { BuildDiagnostic } from "../../lib/contract.js";
import styles from "./studio-view.module.css";

export interface BuildJumpRequest {
  plugin: string;
  file: string;
  line: number;
  column: number;
}

export interface BuildPanelProps {
  /** 当前关注插件（激活 tab 所属插件）；undefined 时显空态。 */
  plugin: string | undefined;
  onJump: (request: BuildJumpRequest) => void;
}

const TARGET_LABEL: Record<BuildDiagnostic["target"], string> = {
  host: "host 半（宿主运行时）",
  client: "client 半（沙箱 iframe）",
};

function formatBytes(bytes: number): string {
  return bytes.toLocaleString("zh-CN");
}

export function BuildPanel({ plugin, onJump }: BuildPanelProps) {
  const store = useStore();
  const state = useClientState(store);

  if (!plugin) {
    return (
      <div className={styles.buildPanel}>
        <p className={styles.buildEmpty}>
          打开一个插件文件后点「构建」，诊断会列在这里。
          <br />
          构建只做 esbuild 语法转译与模块解析，不做 TypeScript 类型检查。
        </p>
      </div>
    );
  }

  const result = state.buildResults[plugin];
  if (!result) {
    return (
      <div className={styles.buildPanel}>
        <p className={styles.buildEmpty}>
          插件 {plugin} 还没有构建记录。
          <br />
          构建只做 esbuild 语法转译与模块解析，不做 TypeScript 类型检查。
        </p>
      </div>
    );
  }

  const jumpable = (diagnostic: BuildDiagnostic): boolean => diagnostic.file !== "";

  return (
    <div className={styles.buildPanel}>
      <div className={styles.buildHead}>
        {result.ok ? (
          <>
            <span className={styles.buildOk}>构建通过</span>
            {result.bundleBytes ? (
              <span className={styles.buildBytes}>
                host {formatBytes(result.bundleBytes.host)} 字节
                {typeof result.bundleBytes.client === "number"
                  ? ` · client ${formatBytes(result.bundleBytes.client)} 字节`
                  : ""}
              </span>
            ) : null}
          </>
        ) : (
          <span className={styles.buildFail}>
            构建失败 · {result.diagnostics.length} 条诊断
          </span>
        )}
      </div>

      {result.ok ? null : (
        (["host", "client"] as const).map((target) => {
          const group = result.diagnostics.filter((diagnostic) => diagnostic.target === target);
          if (group.length === 0) return null;
          return (
            <div key={target} className={styles.diagGroup}>
              <p className={styles.diagGroupTitle}>{TARGET_LABEL[target]}</p>
              {group.map((diagnostic, index) => {
                const canJump = jumpable(diagnostic);
                const location = canJump
                  ? `${diagnostic.file}:${diagnostic.line}:${diagnostic.column}`
                  : "外部依赖（无插件内点位）";
                return (
                  <button
                    key={`${target}-${index}`}
                    type="button"
                    className={canJump ? styles.diagItem : `${styles.diagItem} ${styles.diagExternal}`}
                    disabled={!canJump}
                    title={canJump ? "点击跳到出错位置" : diagnostic.text}
                    onClick={() =>
                      canJump &&
                      onJump({
                        plugin,
                        file: diagnostic.file,
                        line: diagnostic.line,
                        column: diagnostic.column,
                      })
                    }
                  >
                    <span className={styles.diagLoc}>{location}</span>
                    <span className={styles.diagText}>{diagnostic.text}</span>
                  </button>
                );
              })}
            </div>
          );
        })
      )}
    </div>
  );
}
