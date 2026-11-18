/**
 * 左栏文件树（spec §8.1）：插件分组的两级结构——插件组 → 组内文件/目录。
 *
 * 纯展示组件：名录与文件树数据由 StudioView 经 REST 拉取后下发，本组件不发请求。
 * builtin 组只展示来源标签且禁一切编辑动作（它们不在 .warpcode/plugins/ 磁盘目录里）；
 * file 组展开时懒拉文件树，目录按路径深度缩进（walk 回程已是排序后的扁平列表）。
 */
import type { AssemblyEntryView, PluginFileNode } from "../../../lib/plugin-files-client.js";
import { studioDocKey } from "../../lib/studio-draft-store.js";
import styles from "./studio-view.module.css";

export interface FileTreeProps {
  /** 装配名录（GET /api/plugins）。 */
  entries: AssemblyEntryView[];
  /** 各 file 插件已拉回的文件树；undefined = 未展开/未加载。 */
  trees: Record<string, PluginFileNode[] | undefined>;
  /** 正在拉文件树的插件名集合，控制展开行的等待文案。 */
  loadingNames: ReadonlySet<string>;
  /** 当前展开的插件名集合（状态归 StudioView，展开即触发懒拉）。 */
  expanded: ReadonlySet<string>;
  activeKey: string | null;
  onToggle(plugin: string): void;
  onOpenFile(plugin: string, node: PluginFileNode): void;
  onNewFile(plugin: string): void;
  onDeleteFile(plugin: string, node: PluginFileNode): void;
  onDeletePlugin(plugin: string): void;
  onScaffold(): void;
}

/** 路径深度：按目录分隔符计数，目录节点的尾斜杠先去掉以免多算一层。 */
function depthOf(path: string): number {
  const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
  return trimmed.split("/").length - 1;
}

export function FileTree({
  entries,
  trees,
  loadingNames,
  expanded,
  activeKey,
  onToggle,
  onOpenFile,
  onNewFile,
  onDeleteFile,
  onDeletePlugin,
  onScaffold,
}: FileTreeProps) {
  // 隐式默认件单独成组：它们不来自磁盘清单，没有文件树可展开，只承担可见性；
  // 显式清单条目（含显式登记的 builtin: 行）走下面的常规渲染。
  const implicitEntries = entries.filter((entry) => entry.implicit === true);
  const declaredEntries = entries.filter((entry) => entry.implicit !== true);
  return (
    <nav className={styles.fileTree} aria-label="插件文件树">
      <button
        type="button"
        className={styles.scaffoldEntry}
        onClick={onScaffold}
        title="经模板新建插件（零终端起步）"
      >
        + 新建插件
      </button>

      {entries.length === 0 ? (
        <p className={styles.treeEmpty}>装配清单为空，点「新建插件」开始</p>
      ) : null}

      {implicitEntries.length > 0 ? (
        <section className={styles.implicitGroup} aria-label="隐式默认装配">
          <h4 className={styles.implicitHeading}>默认装配 · 隐式生效（{implicitEntries.length}）</h4>
          {implicitEntries.map((entry) => (
            <div
              key={entry.ref}
              className={styles.builtinRow}
              title="内置插件不在工作区磁盘上，不可在网页编辑"
            >
              <span className={styles.builtinName}>{entry.name}</span>
              <span className={styles.builtinTag}>内置不可编辑</span>
            </div>
          ))}
          <p className={styles.implicitHint}>无 assembly.jsonc 时由加载器自动装配；启停见「装配树」</p>
        </section>
      ) : null}

      {declaredEntries.map((entry) => {
        if (entry.kind === "builtin") {
          // 显式登记进清单的内置件同样没有磁盘目录可展开：置灰行只承担"系统里装了什么"的可见性。
          return (
            <div key={entry.ref} className={styles.builtinRow} title="内置插件不可在网页编辑">
              <span className={styles.builtinName}>{entry.name}</span>
              <span className={styles.builtinTag}>内置不可编辑</span>
            </div>
          );
        }

        const isOpen = expanded.has(entry.name);
        const nodes = trees[entry.name];
        const loading = loadingNames.has(entry.name);
        return (
          <div key={entry.ref} className={styles.pluginGroup}>
            <div className={styles.pluginGroupHeader}>
              <button
                type="button"
                className={styles.pluginChevron}
                aria-expanded={isOpen}
                aria-label={isOpen ? `收起 ${entry.name}` : `展开 ${entry.name}`}
                onClick={() => onToggle(entry.name)}
              >
                {isOpen ? "▾" : "▸"}
              </button>
              <button
                type="button"
                className={styles.pluginNameBtn}
                title={entry.enabled ? "file 插件，点击展开文件" : "该条目在装配清单中被禁用"}
                onClick={() => onToggle(entry.name)}
              >
                {entry.name}
                {entry.enabled ? null : <span className={styles.disabledTag}>已禁用</span>}
              </button>
              {isOpen ? (
                <span className={styles.pluginActions}>
                  <button
                    type="button"
                    className={styles.miniBtn}
                    title="新建文件"
                    onClick={() => onNewFile(entry.name)}
                  >
                    ＋文件
                  </button>
                  <button
                    type="button"
                    className={styles.miniDangerBtn}
                    title="删除整个插件（挂载态会被服务端拒绝）"
                    onClick={() => onDeletePlugin(entry.name)}
                  >
                    删除
                  </button>
                </span>
              ) : null}
            </div>

            {isOpen ? (
              <div className={styles.pluginFiles}>
                {loading ? <p className={styles.treeHint}>加载中…</p> : null}
                {!loading && nodes && nodes.length === 0 ? (
                  <p className={styles.treeHint}>空目录</p>
                ) : null}
                {nodes?.map((node) =>
                  node.type === "directory" ? (
                    <div
                      key={node.path}
                      className={styles.directoryRow}
                      style={{ paddingLeft: 8 + depthOf(node.path) * 14 }}
                    >
                      {node.path.endsWith("/") ? node.path.slice(0, -1) : node.path}/
                    </div>
                  ) : (
                    <div
                      key={node.path}
                      className={styles.fileRow}
                      style={{ paddingLeft: 8 + depthOf(node.path) * 14 }}
                    >
                      <button
                        type="button"
                        className={
                          activeKey === studioDocKey(entry.name, node.path)
                            ? `${styles.fileBtn} ${styles.fileBtnActive}`
                            : styles.fileBtn
                        }
                        title={node.path}
                        onClick={() => onOpenFile(entry.name, node)}
                      >
                        {node.path.split("/").at(-1)}
                      </button>
                      <button
                        type="button"
                        className={styles.miniDangerBtn}
                        title={`删除文件 ${node.path}`}
                        onClick={() => onDeleteFile(entry.name, node)}
                      >
                        ×
                      </button>
                    </div>
                  ),
                )}
              </div>
            ) : null}
          </div>
        );
      })}
    </nav>
  );
}
