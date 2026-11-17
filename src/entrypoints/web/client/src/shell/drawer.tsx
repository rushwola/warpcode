/**
 * 右抽屉壳（spec §8.3）：事件流 / 时间线两个互斥 tab，宽 420px 不支持拖拽调宽。
 * 抽屉只在主区为对话时存在（App 已保证装配树全屏时不渲染本组件）。
 */
import { useStore } from "../store-context.js";
import { useClientState } from "../lib/use-store.js";
import { useRegionFontScale } from "../lib/use-settings.js";
import type { DrawerView } from "../lib/state.js";
import { EventTail } from "../views/event-tail.js";
import { TimelineView } from "../views/timeline-view.js";
import styles from "./drawer.module.css";

const TABS: Array<{ key: Exclude<DrawerView, "closed">; label: string }> = [
  { key: "events", label: "事件流" },
  { key: "timeline", label: "时间线" },
];

export function Drawer() {
  const store = useStore();
  const state = useClientState(store);
  const active = state.view.drawer === "closed" ? "events" : state.view.drawer;
  // 右抽屉区域字号覆写点；事件流 tail 与时间线两个 tab 都在这棵子树内。
  const drawerRef = useRegionFontScale("drawer");

  return (
    <aside ref={drawerRef} className={styles.drawer}>
      <div className={styles.header}>
        <div className={styles.tabs} role="tablist">
          {TABS.map((tab) => (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={active === tab.key}
              className={`${styles.tab} ${active === tab.key ? styles.active : ""}`}
              onClick={() => store.setView({ drawer: tab.key })}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className={styles.close}
          title="收起抽屉"
          onClick={() => store.setView({ drawer: "closed" })}
        >
          ×
        </button>
      </div>
      <div className={styles.body}>
        {active === "events" ? <EventTail /> : <TimelineView />}
      </div>
    </aside>
  );
}
