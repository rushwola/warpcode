/**
 * 编辑器 tab 条（spec §8.1）：多 tab、脏点 ●、切 tab 不丢草稿、关 tab。
 *
 * tab 集合与草稿全部来自 StudioDraftStore（外部 store），本组件只做渲染与本地
 * 二次确认态：脏 tab 首次点 × 不直接关，先在条下展开内联确认，避免一次误点击
 * 无声丢弃未保存修改。不使用 window.confirm——jsdom 不实现该 API，且内联确认
 * 在浏览器里也比系统弹窗更贴合工作台风格。
 */
import { useState } from "react";
import { useStudioDraft } from "../../lib/use-studio-draft.js";
import { closeTab, setActiveTab } from "../../lib/studio-draft-store.js";
import styles from "./studio-view.module.css";

export function EditorTabs() {
  const { openTabs, activeKey, docs } = useStudioDraft();
  // 等待"丢弃确认"的 tab 键；null 表示当前没有展开的确认条。
  const [confirmKey, setConfirmKey] = useState<string | null>(null);

  if (openTabs.length === 0) return null;

  function requestClose(key: string): void {
    const doc = docs[key];
    // 干净文档直接关；脏文档进二次确认。
    if (doc?.dirty) {
      setConfirmKey(key);
    } else {
      closeTab(key);
      setConfirmKey(null);
    }
  }

  const confirming = confirmKey ? docs[confirmKey] : undefined;

  return (
    <div>
      <div className={styles.tabsBar} role="tablist" aria-label="编辑器标签页">
        {openTabs.map((tab) => {
          const doc = docs[tab.key];
          const active = tab.key === activeKey;
          return (
            <div
              key={tab.key}
              role="tab"
              aria-selected={active}
              className={active ? `${styles.editorTab} ${styles.editorTabActive}` : styles.editorTab}
            >
              <button
                type="button"
                className={styles.tabName}
                title={`${tab.plugin}/${tab.path}`}
                onClick={() => {
                  setActiveTab(tab.key);
                  setConfirmKey(null);
                }}
              >
                {tab.path.split("/").at(-1)}
                {doc?.dirty ? <span className={styles.tabDirty} title="有未保存修改"> ●</span> : null}
              </button>
              <button
                type="button"
                className={styles.tabClose}
                title="关闭标签页"
                aria-label={`关闭 ${tab.path}`}
                onClick={() => requestClose(tab.key)}
              >
                ×
              </button>
            </div>
          );
        })}
      </div>
      {confirming ? (
        <div className={styles.tabConfirm} role="alert">
          <span>
            {confirming.path} 有未保存修改，关闭将丢弃这些修改。
          </span>
          <button
            type="button"
            className={styles.dangerBtn}
            onClick={() => {
              closeTab(confirmKey as string);
              setConfirmKey(null);
            }}
          >
            丢弃并关闭
          </button>
          <button type="button" className={styles.ghostBtn} onClick={() => setConfirmKey(null)}>
            取消
          </button>
        </div>
      ) : null}
    </div>
  );
}
