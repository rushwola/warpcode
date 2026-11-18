/**
 * 右抽屉壳（spec §8.3）：事件流 / 时间线 / 插件挂卡三个互斥 tab，宽 420px 不支持拖拽。
 * 装配树全屏独占时不渲染本组件；对话与部件工作室两态可同屏（App 已保证）。
 */
import { useStore } from "../store-context.js";
import { useClientState } from "../lib/use-store.js";
import { useRegionFontScale } from "../lib/use-settings.js";
import type { DrawerView } from "../lib/state.js";
import { EventTail } from "../views/event-tail.js";
import { TimelineView } from "../views/timeline-view.js";
import { IframeHost } from "../components/iframe-host.js";
import styles from "./drawer.module.css";

const TABS: Array<{ key: Exclude<DrawerView, "closed">; label: string }> = [
  { key: "events", label: "事件流" },
  { key: "timeline", label: "时间线" },
  { key: "plugins", label: "插件" },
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
        {active === "events" ? (
          <EventTail />
        ) : active === "timeline" ? (
          <TimelineView />
        ) : null}
        {/*
          * iframe 层跨 tab 常驻：切走插件 tab 只加 hidden 隐藏，不卸载文档，
          * 避免插件运行态（订阅、内存 UI）随 tab 点击重建。抽屉整体关闭时 App 会
          * 卸载 Drawer，那时 iframe 才随卡片销毁——该边界登记在 β3 dogfood 手册。
          * 显式 [hidden] 规则是必需的：作者样式的 display:flex 会压过 UA 的 hidden 默认态。
          */}
        <div hidden={active !== "plugins"} className={styles.frameLayer}>
          <IframeHost />
        </div>
      </div>
    </aside>
  );
}
