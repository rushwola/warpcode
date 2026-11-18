/**
 * 侧栏（spec §8.3）：品牌区 + 五导航 + 中断/reload 调试动作 + 人体状态卡。
 * 收缩态（rail 56px）只留图标，文字与状态卡隐藏——底栏有同份投影，不产生信息盲区。
 */
import { useState } from "react";
import { useStore } from "../store-context.js";
import { useClientState } from "../lib/use-store.js";
import { useRegionFontScale } from "../lib/use-settings.js";
import type { DrawerView, MainView } from "../lib/state.js";
import styles from "./sidebar.module.css";

/** 导航项定义：主区两项互斥切换，抽屉两项互斥 tab。 */
const NAV_ITEMS: Array<{
  key: string;
  icon: string;
  label: string;
  title: string;
  apply: (store: ReturnType<typeof useStore>) => void;
  isActive: (view: { main: MainView; drawer: DrawerView }) => boolean;
}> = [
  {
    key: "chat",
    icon: "💬",
    label: "对话",
    title: "对话流",
    apply: (store) => store.setView({ main: "chat" }),
    isActive: (view) => view.main === "chat" && view.drawer === "closed",
  },
  {
    key: "events",
    icon: "📡",
    label: "事件流",
    title: "投影事件 tail",
    apply: (store) => store.setView({ main: "chat", drawer: "events" }),
    isActive: (view) => view.drawer === "events",
  },
  {
    key: "timeline",
    icon: "⏱",
    label: "时间线",
    title: "turn 段耗时",
    apply: (store) => store.setView({ main: "chat", drawer: "timeline" }),
    isActive: (view) => view.drawer === "timeline",
  },
  {
    key: "assembly",
    icon: "🫀",
    label: "装配树",
    title: "经络解剖图（只读）",
    apply: (store) => store.setView({ main: "assembly", drawer: "closed" }),
    isActive: (view) => view.main === "assembly",
  },
  {
    key: "studio",
    icon: "🧩",
    label: "部件",
    title: "部件工作室：浏览器内编写/构建/装载插件",
    // 工作室与右抽屉可同屏（spec §8.1），故不动 drawer，只切主区。
    apply: (store) => store.setView({ main: "studio" }),
    isActive: (view) => view.main === "studio",
  },
  {
    key: "canvas",
    icon: "🎛",
    label: "画布",
    title: "装配画布：拖素材、接经络、保存 bindings",
    apply: (store) => store.setView({ main: "canvas", drawer: "closed" }),
    isActive: (view) => view.main === "canvas",
  },
];

export function Sidebar({ onOpenSettings }: { onOpenSettings: () => void }) {
  const store = useStore();
  const state = useClientState(store);
  const [reloadName, setReloadName] = useState("");
  // 侧栏区域字号覆写点；null（跟随全局）时 ref 效果会清掉 inline 变量恢复继承。
  const sidebarRef = useRegionFontScale("sidebar");

  const turnBusy =
    state.turn.state === "running" || state.turn.state === "waiting_permission";
  const pluginCount = state.assembly?.plugins.length;
  const workspace = state.hello?.workspace ?? "—";

  return (
    <aside
      ref={sidebarRef}
      className={`${styles.sidebar} ${state.view.rail === "rail" ? styles.rail : ""}`}
    >
      <div className={styles.brand}>
        <span className={styles.brandMark}>经</span>
        <span className={styles.brandText}>
          <span className={styles.brandName}>Warpcode v2</span>
          <span className={styles.brandSub}>经络观测台 · β2</span>
        </span>
        <button
          type="button"
          className={styles.collapseBtn}
          title={state.view.rail === "rail" ? "展开侧栏" : "收缩侧栏"}
          onClick={() =>
            store.setView({ rail: state.view.rail === "rail" ? "expanded" : "rail" })
          }
        >
          {state.view.rail === "rail" ? "»" : "«"}
        </button>
      </div>

      <nav className={styles.nav}>
        {NAV_ITEMS.map((item) => (
          <button
            key={item.key}
            type="button"
            title={item.title}
            className={`${styles.navItem} ${item.isActive(state.view) ? styles.active : ""}`}
            onClick={() => item.apply(store)}
          >
            <span className={styles.navIcon}>{item.icon}</span>
            <span>{item.label}</span>
          </button>
        ))}
      </nav>

      <div className={styles.actions}>
        <button
          type="button"
          className={styles.abortBtn}
          title="中断当前 turn（与 REPL 走同一 abortTurn 指令）"
          disabled={!turnBusy}
          onClick={() => void store.abortTurn()}
        >
          ■ 中断 turn
        </button>
      </div>

      <form
        className={styles.reload}
        onSubmit={(event) => {
          event.preventDefault();
          const name = reloadName.trim();
          if (name) {
            void store.reloadPlugin(name);
            setReloadName("");
          }
        }}
      >
        <input
          className={styles.reloadInput}
          placeholder="reload 插件名…"
          value={reloadName}
          onChange={(event) => setReloadName(event.target.value)}
        />
        <button type="submit" className={styles.reloadBtn}>
          插件 reload
        </button>
      </form>

      <div className={styles.bodyCard}>
        <div className={styles.bodyCardTitle}>
          <span
            className={`${styles.light} ${state.observabilityAvailable ? styles.open : styles.closed}`}
            style={{ display: "inline-block", marginRight: 6 }}
          />
          人体状态
        </div>
        <div className={styles.metricRow}>
          <span>装载插件</span>
          <span className={styles.metricValue}>{pluginCount ?? "—"}</span>
        </div>
        <div className={styles.metricRow}>
          <span>观测人体</span>
          <span className={styles.metricValue}>
            {state.observabilityAvailable ? "在场" : "缺席"}
          </span>
        </div>
        <div className={styles.metricRow}>
          <span>最近 seq</span>
          <span className={styles.metricValue}>{state.lastSeq}</span>
        </div>
        <div className={styles.workspacePath} title={workspace}>
          {workspace}
        </div>
      </div>

      {/* 设置入口沉在侧栏最底（VS Code 肌肉记忆位），与人体状态卡成组、带上分隔线。 */}
      <div className={styles.settings}>
        <button
          type="button"
          className={styles.settingsBtn}
          title="系统设置（分区字号等本机偏好）"
          onClick={onOpenSettings}
        >
          <span className={styles.navIcon}>⚙</span>
          <span className={styles.settingsLabel}>系统设置</span>
        </button>
      </div>
    </aside>
  );
}
