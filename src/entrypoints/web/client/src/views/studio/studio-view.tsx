/**
 * 部件工作室主视图（β3 spec §8.1/§8.2）：左文件树 + 中编辑区 + 下构建面板。
 *
 * 编排职责，本身不持有业务真相：
 *   - 服务端事实（名录/文件树/文件内容/构建结果/装配态）走 PluginFilesClient（REST）
 *     与 ClientStore（WS 投影）两条既有传输路，无特权通道；
 *   - 草稿事实（tab/脏标记/冲突）走 StudioDraftStore 外部 store，保存成功才对账；
 *   - 本组件本地只放 flight、展开集合、向导开关、跳位 nonce 等临时 UI 态。
 * 所有异步动作统一过 withFlight：飞行中锁按钮，错误折成顶部状态条，不弹原生 alert。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AssemblyEntryView,
  DraftPluginView,
  PluginFileNode,
  ScaffoldTemplateId,
} from "../../../lib/plugin-files-client.js";
import { useStore } from "../../store-context.js";
import { useClientState } from "../../lib/use-store.js";
import { useStudioDraft } from "../../lib/use-studio-draft.js";
import {
  closePlugin,
  closeTab,
  editDoc,
  markSaved,
  openDoc,
  openNewDoc,
  refreshDoc,
  resolveConflict,
  setActiveTab,
  studioDocKey,
} from "../../lib/studio-draft-store.js";
import type { EditorJump } from "./code-editor.js";
import { CodeEditor } from "./code-editor.js";
import { BodyBindingBanner } from "../body/body-binding-banner.js";
import { EditorTabs } from "./editor-tabs.js";
import { FileTree } from "./file-tree.js";
import { BuildPanel } from "./build-panel.js";
import type { BuildJumpRequest } from "./build-panel.js";
import { ScaffoldDialog } from "./scaffold-dialog.js";
import { useFilesClient } from "./studio-client-context.js";
import styles from "./studio-view.module.css";

/** 删除确认弹窗的等待态：path 缺省即整插件删除。 */
interface PendingDelete {
  kind: "file" | "plugin";
  plugin: string;
  path?: string;
}

function errorText(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

export function StudioView() {
  const client = useFilesClient();
  const store = useStore();
  const state = useClientState(store);
  const studio = useStudioDraft();

  // ── 本地临时 UI 态（不上总线、不入草稿 store、刷新即丢）──
  const [entries, setEntries] = useState<AssemblyEntryView[] | null>(null);
  // β4.0：磁盘草稿（未登记）与名录并行加载，文件树据此渲染「草稿 · 未登记」分组。
  const [drafts, setDrafts] = useState<DraftPluginView[]>([]);
  const [trees, setTrees] = useState<Record<string, PluginFileNode[] | undefined>>({});
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [loadingNames, setLoadingNames] = useState<ReadonlySet<string>>(() => new Set());
  const [scaffoldOpen, setScaffoldOpen] = useState(false);
  const [newFileDraft, setNewFileDraft] = useState<{ plugin: string; path: string } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [flight, setFlight] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "error" | "info"; text: string } | null>(null);
  const [jump, setJump] = useState<EditorJump | null>(null);
  const jumpNonce = useRef(0);

  // 首挂载拉装配名录与磁盘草稿；StrictMode 双调用下 cancelled 标志保证旧请求不覆盖新状态。
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [list, draftList] = await Promise.all([
          client.listEffectiveAssembly(),
          client.listDraftPlugins(),
        ]);
        if (!cancelled) {
          setEntries(list);
          setDrafts(draftList);
        }
      } catch (caught) {
        if (!cancelled) setNotice({ kind: "error", text: errorText(caught) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client]);

  /**
   * 飞行态骨架：label 期间锁全部动作按钮，错误折顶部状态条并向上 re-throw，
   * 让自带错误 UI 的调用方（脚手架向导）也能在弹窗内展示同一条消息。
   */
  async function withFlight<T>(label: string, task: () => Promise<T>): Promise<T> {
    setFlight(label);
    setNotice(null);
    try {
      return await task();
    } catch (caught) {
      setNotice({ kind: "error", text: errorText(caught) });
      throw caught;
    } finally {
      setFlight(null);
    }
  }

  /** 懒拉某插件的文件树；已拉过不重复请求，loading 集合驱动"加载中"文案。 */
  async function ensureTree(plugin: string): Promise<void> {
    if (trees[plugin]) return;
    setLoadingNames((prev) => new Set(prev).add(plugin));
    try {
      const files = await client.listFiles(plugin);
      setTrees((prev) => ({ ...prev, [plugin]: files }));
    } finally {
      setLoadingNames((prev) => {
        const next = new Set(prev);
        next.delete(plugin);
        return next;
      });
    }
  }

  function handleToggle(plugin: string): void {
    if (expanded.has(plugin)) {
      setExpanded((prev) => {
        const next = new Set(prev);
        next.delete(plugin);
        return next;
      });
    } else {
      setExpanded((prev) => new Set(prev).add(plugin));
      // 树加载失败不锁 UI：状态条显消息，下次展开重试。
      void ensureTree(plugin).catch((caught) =>
        setNotice({ kind: "error", text: errorText(caught) }),
      );
    }
  }

  async function handleOpenFile(plugin: string, node: PluginFileNode): Promise<void> {
    const key = studioDocKey(plugin, node.path);
    // 已打开的文档绝不重新读盘覆盖：脏草稿保护，切 tab 只激活（store 内同纪律）。
    if (studio.docs[key]) {
      setActiveTab(key);
      return;
    }
    try {
      await withFlight(`打开 ${node.path}`, async () => {
        const file = await client.readFile(plugin, node.path);
        openDoc(plugin, file.path, file.content, file.mtimeMs);
      });
    } catch {
      // withFlight 已折状态条，这里吞掉避免未处理拒绝。
    }
  }

  /** 保存单个文档；新文件（无 mtime 基线）首存成功后补拉文件树让其现身。 */
  async function saveDoc(key: string): Promise<void> {
    const doc = studio.docs[key];
    if (!doc || !doc.dirty) return;
    try {
      await withFlight(`保存 ${doc.path}`, async () => {
        await client.writeFile(doc.plugin, doc.path, doc.content);
        const wasNew = doc.savedMtime === undefined;
        markSaved(key);
        if (wasNew) await ensureTree(doc.plugin);
      });
    } catch {
      // 同上：错误已在状态条。
    }
  }

  async function handleSaveAll(): Promise<void> {
    const dirtyKeys = Object.values(studio.docs)
      .filter((doc) => doc.dirty)
      .map((doc) => studioDocKey(doc.plugin, doc.path));
    if (dirtyKeys.length === 0) return;
    try {
      await withFlight(`保存 ${dirtyKeys.length} 个文件`, async () => {
        // 串行写：同插件多文件并发 PUT 无收益，且让首条错误自然中止后续。
        for (const key of dirtyKeys) {
          const doc = studio.docs[key];
          await client.writeFile(doc.plugin, doc.path, doc.content);
          const wasNew = doc.savedMtime === undefined;
          markSaved(key);
          if (wasNew) await ensureTree(doc.plugin);
        }
      });
    } catch {
      // 已保存的保持已保存态，未保存的仍是脏草稿，用户修正后重试即可。
    }
  }

  const activeKey = studio.activeKey;
  const activeDoc = activeKey ? studio.docs[activeKey] : undefined;
  const activePlugin = activeDoc?.plugin;
  const activeDiagnostics = activePlugin
    ? (state.buildResults[activePlugin]?.diagnostics ?? [])
    : [];
  const hasDirty = Object.values(studio.docs).some((doc) => doc.dirty);

  /** 只构建不装载：失败收敛为 ok:false 回程（不 reject），面板读诊断即可。 */
  async function handleBuild(): Promise<void> {
    if (!activePlugin) return;
    try {
      await withFlight(`构建 ${activePlugin}`, () => store.buildPlugin(activePlugin));
    } catch {
      // 传输层失败已折状态条；构建本身的语法失败走 buildResults 不进这里。
    }
  }

  // 装配态以观测快照为唯一判据，客户端不乐观推断（β2 单一事实源纪律）。
  const mountedNames = useMemo(
    () => new Set((state.assembly?.plugins ?? []).map((plugin) => plugin.name)),
    [state.assembly],
  );
  const activeMounted = activePlugin ? mountedNames.has(activePlugin) : false;

  async function handleMountOrReload(): Promise<void> {
    if (!activePlugin) return;
    const label = activeMounted ? "Reload" : "装载";
    try {
      await withFlight(`${label} ${activePlugin}`, async () => {
        if (activeMounted) await store.reloadPlugin(activePlugin);
        else await store.mountPlugin(activePlugin);
        // 信任问句/装载结果都经投影帧到达，拉快照对账拓扑。
        await store.refreshAssembly();
      });
    } catch {
      // mount/reload 内部已折 transportError，状态条再显一份不冲突。
    }
  }

  /**
   * 手动刷新（spec §8.2：外部变更不静默合并）：重拉名录、全部已展开树与激活文档；
   * 激活文档是未落盘新文件时跳过读盘（必然 404），store 对它本也是 no-op。
   */
  /** 同时刷新名录与磁盘草稿（join/leave/scaffold 后调用，保持两个真相源同步）。 */
  async function refreshDirectory(): Promise<void> {
    const [list, draftList] = await Promise.all([
      client.listEffectiveAssembly(),
      client.listDraftPlugins(),
    ]);
    setEntries(list);
    setDrafts(draftList);
  }

  /** β4.0：把草稿登记进清单（只登记，不挂载；要运行再点装载）。 */
  async function handleJoin(name: string): Promise<void> {
    try {
      await withFlight(`加入装配 ${name}`, async () => {
        await store.joinAssembly(name);
        await refreshDirectory();
      });
    } catch {
      // 状态条已显错。
    }
  }

  /** β4.0：移出清单但保留磁盘目录，插件回到草稿分组。 */
  async function handleLeave(name: string): Promise<void> {
    try {
      await withFlight(`移出清单 ${name}`, async () => {
        await store.leaveAssembly(name);
        await refreshDirectory();
      });
    } catch {
      // 状态条已显错。
    }
  }

  async function handleRefresh(): Promise<void> {
    try {
      await withFlight("刷新", async () => {
        await refreshDirectory();
        const names = [...expanded];
        const pairs = await Promise.all(
          names.map(async (name) => [name, await client.listFiles(name)] as const),
        );
        setTrees((prev) => {
          const next = { ...prev };
          for (const [name, files] of pairs) next[name] = files;
          return next;
        });
        if (activeDoc && activeKey && activeDoc.savedMtime !== undefined) {
          const file = await client.readFile(activeDoc.plugin, activeDoc.path);
          refreshDoc(activeKey, file.content, file.mtimeMs);
        }
      });
    } catch {
      // 状态条已显错。
    }
  }

  /** 脚手架成功后刷新名录/草稿并自动打开 index.ts，形成零终端闭环。 */
  async function handleScaffold(name: string, template: ScaffoldTemplateId): Promise<void> {
    // 不在此吞错：向导需要 catch 后在弹窗内显服务端消息（withFlight 会 re-throw）。
    await withFlight(`创建 ${name}`, async () => {
      const result = await client.scaffold(name, template);
      // β4.0：scaffold 只创作，新插件出现在草稿组而非名录；两个真相源都刷新。
      await refreshDirectory();
      setExpanded((prev) => new Set(prev).add(name));
      const files = await client.listFiles(name);
      setTrees((prev) => ({ ...prev, [name]: files }));
      // 两模板都产出 index.ts 宿主入口；防御性回退到首个文件。
      const entry = result.files.includes("index.ts") ? "index.ts" : result.files[0];
      const file = await client.readFile(name, entry);
      openDoc(name, file.path, file.content, file.mtimeMs);
    });
  }

  function commitNewFile(): void {
    if (!newFileDraft) return;
    const path = newFileDraft.path.trim();
    if (!path) return;
    openNewDoc(newFileDraft.plugin, path);
    setNewFileDraft(null);
  }

  async function confirmDelete(): Promise<void> {
    const target = pendingDelete;
    if (!target) return;
    setPendingDelete(null);
    try {
      await withFlight("删除", async () => {
        if (target.kind === "file" && target.path) {
          await client.deleteFile(target.plugin, target.path);
          closeTab(studioDocKey(target.plugin, target.path));
          await ensureTree(target.plugin);
        } else {
          // 挂载态由服务端拒成 409，错误消息会提示先卸载。
          await client.removePlugin(target.plugin);
          closePlugin(target.plugin);
          setTrees((prev) => {
            const next = { ...prev };
            delete next[target.plugin];
            return next;
          });
          setExpanded((prev) => {
            const next = new Set(prev);
            next.delete(target.plugin);
            return next;
          });
          setEntries(await client.listEffectiveAssembly());
        }
      });
    } catch {
      // 状态条已显错（典型：挂载态删除 409）。
    }
  }

  /** 构建面板跳位：目标 tab 没开就先读盘打开，再用单调 nonce 驱动 CM 定位 effect。 */
  async function handleJump(request: BuildJumpRequest): Promise<void> {
    const key = studioDocKey(request.plugin, request.file);
    try {
      if (!studio.docs[key]) {
        const file = await client.readFile(request.plugin, request.file);
        openDoc(request.plugin, file.path, file.content, file.mtimeMs);
      } else {
        setActiveTab(key);
      }
      jumpNonce.current += 1;
      setJump({ line: request.line, column: request.column, nonce: jumpNonce.current });
    } catch (caught) {
      setNotice({ kind: "error", text: errorText(caught) });
    }
  }

  const busy = flight !== null;
  // 隐式默认件（无清单时加载器回退的默认人体）：驱动文件树分组与语义替换横幅。
  const implicitEntries = (entries ?? []).filter((entry) => entry.implicit === true);

  return (
    <div className={styles.view}>
      <BodyBindingBanner />
      {notice ? (
        <p
          className={`${styles.statusBanner} ${notice.kind === "error" ? styles.statusError : styles.statusInfo}`}
          role="alert"
        >
          {notice.text}
        </p>
      ) : null}

      <div className={styles.studioGrid}>
        <div className={styles.treeColumn}>
          {newFileDraft ? (
            <div className={styles.newFileRow}>
              <input
                autoFocus
                className={styles.newFileInput}
                aria-label={`${newFileDraft.plugin} 新文件相对路径`}
                placeholder="例如 src/next.ts"
                value={newFileDraft.path}
                onChange={(event) =>
                  setNewFileDraft({ ...newFileDraft, path: event.target.value })
                }
                onKeyDown={(event) => {
                  if (event.key === "Enter") commitNewFile();
                  if (event.key === "Escape") setNewFileDraft(null);
                }}
              />
              <button
                type="button"
                className={styles.miniBtn}
                title="创建并打开"
                onClick={commitNewFile}
              >
                建
              </button>
              <button
                type="button"
                className={styles.miniDangerBtn}
                title="取消"
                onClick={() => setNewFileDraft(null)}
              >
                消
              </button>
            </div>
          ) : null}

          {implicitEntries.length > 0 ? (
            <div className={styles.implicitBanner} role="note">
              当前无装配清单，运行时隐式装配 {implicitEntries.length} 件内置部件（见下，只读）；
              首次新建插件后清单只含你登记的部件，默认件需显式写回清单才会继续装配。
              启停与资源状态去左栏「装配树」。
            </div>
          ) : null}

          <FileTree
            entries={entries ?? []}
            trees={trees}
            loadingNames={loadingNames}
            expanded={expanded}
            activeKey={activeKey}
            onToggle={handleToggle}
            onOpenFile={(plugin, node) => void handleOpenFile(plugin, node)}
            onNewFile={(plugin) => setNewFileDraft({ plugin, path: "" })}
            onDeleteFile={(plugin, node) =>
              setPendingDelete({ kind: "file", plugin, path: node.path })
            }
            onDeletePlugin={(plugin) => setPendingDelete({ kind: "plugin", plugin })}
            onScaffold={() => setScaffoldOpen(true)}
            drafts={drafts}
            onJoin={(plugin) => void handleJoin(plugin)}
            onLeave={(plugin) => void handleLeave(plugin)}
          />
        </div>

        <div className={styles.editorColumn}>
          <div className={styles.actionBar}>
            <span className={styles.actionTitle}>
              {flight ?? (activeDoc ? `${activeDoc.plugin}/${activeDoc.path}` : "部件工作室")}
            </span>
            <button
              type="button"
              className={styles.actionBtn}
              disabled={busy || !hasDirty}
              title="保存全部脏文档"
              onClick={() => void handleSaveAll()}
            >
              保存全部
            </button>
            <button
              type="button"
              className={styles.actionBtn}
              disabled={busy || !activePlugin}
              title="esbuild 构建（不做类型检查）"
              onClick={() => void handleBuild()}
            >
              构建
            </button>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={busy || !activePlugin}
              title={activeMounted ? "重新装载（hash 变化时会再问信任）" : "装载到运行时（可能弹信任问句）"}
              onClick={() => void handleMountOrReload()}
            >
              {activeMounted ? "Reload" : "装载"}
            </button>
            <button
              type="button"
              className={styles.actionBtn}
              disabled={busy}
              title="重拉名录/文件树并对账当前文件的外部变更"
              onClick={() => void handleRefresh()}
            >
              刷新
            </button>
          </div>

          {activeDoc?.conflict && activeKey ? (
            <div className={styles.conflictBanner} role="alert">
              <span>检测到磁盘上的外部改动：保存会覆盖磁盘版本，放弃则回滚到磁盘版本。</span>
              <span className={styles.conflictActions}>
                <button
                  type="button"
                  className={styles.actionBtn}
                  onClick={() => resolveConflict(activeKey, "overwrite")}
                >
                  以本地为准
                </button>
                <button
                  type="button"
                  className={styles.ghostBtn}
                  onClick={() => resolveConflict(activeKey, "discard")}
                >
                  放弃本地修改
                </button>
              </span>
            </div>
          ) : null}

          <EditorTabs />

          {activeDoc ? (
            <CodeEditor
              key={activeKey}
              doc={activeDoc}
              diagnostics={activeDiagnostics}
              jump={jump}
              onEdit={(content) => activeKey && editDoc(activeKey, content)}
            />
          ) : (
            <div className={styles.emptyEditor}>
              从左侧文件树打开文件，或点「新建插件」零终端创建一个部件
            </div>
          )}

          <BuildPanel plugin={activePlugin} onJump={handleJump} />
        </div>
      </div>

      <ScaffoldDialog
        open={scaffoldOpen}
        onClose={() => setScaffoldOpen(false)}
        onCreate={handleScaffold}
      />

      {pendingDelete ? (
        <div
          className={styles.backdrop}
          role="presentation"
          onClick={() => setPendingDelete(null)}
        >
          <div
            className={styles.dialog}
            role="dialog"
            aria-modal="true"
            aria-label="确认删除"
            onClick={(event) => event.stopPropagation()}
          >
            <header className={styles.dialogHeader}>
              <span>确认删除</span>
              <button
                type="button"
                className={styles.iconBtn}
                aria-label="关闭确认框"
                onClick={() => setPendingDelete(null)}
              >
                ×
              </button>
            </header>
            <div className={styles.dialogBody}>
              <p className={styles.confirmText}>
                {pendingDelete.kind === "file" ? (
                  <>
                    将删除文件 <span className={styles.confirmMono}>{pendingDelete.path}</span>
                    ，该操作不可撤销。
                  </>
                ) : (
                  <>
                    将删除整个插件目录 <span className={styles.confirmMono}>{pendingDelete.plugin}</span>
                    ；挂载态插件会被服务端拒绝，需先卸载。trust.json 记录刻意保留。
                  </>
                )}
              </p>
            </div>
            <footer className={styles.dialogFooter}>
              <button
                type="button"
                className={styles.ghostBtn}
                onClick={() => setPendingDelete(null)}
              >
                取消
              </button>
              <button
                type="button"
                className={styles.dangerBtn}
                onClick={() => void confirmDelete()}
              >
                删除
              </button>
            </footer>
          </div>
        </div>
      ) : null}
    </div>
  );
}
