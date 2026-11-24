/**
 * 侧栏（C1 信息架构重构）：品牌区 + 分两区的四视图导航 + 中断动作 + 人体状态卡。
 *
 * 分区依据用户角色：
 * - 使用：功能使用者的主入口（对话）；
 * - 创作：插件作者的工作台（部件=创作、画布=编排、装配树=运行态检查）。
 * 观测（事件流/时间线/插件）是全局抽屉而非顶级视图，入口在底栏 StatusBar 的「观测」开关。
 * 收缩态（rail 56px）只留图标，分区标题与状态卡隐藏——底栏有同份投影，不产生信息盲区。
 */
import { useClientState } from "../lib/use-store.js";
import { useRegionFontScale } from "../lib/use-settings.js";
import { useStore } from "../store-context.js";
import type { DrawerView, MainView } from "../lib/state.js";
import styles from "./sidebar.module.css";

/** 主区视图项：全屏互斥切换（drawer 是附属抽屉，不在此列）。 */
interface NavItem {
  key: string;
  icon: string;
  label: string;
  title: string;
  apply: (store: ReturnType<typeof useStore>) => void;
  isActive: (view: { main: MainView; drawer: DrawerView }) => boolean;
}

const USE_ITEMS: NavItem[] = [
  {
    key: "chat",
    icon: "💬",
    label: "对话",
    title: "对话流",
    apply: (store) => store.setView({ main: "chat" }),
    isActive: (view) => view.main === "chat",
  },
];

const CREATE_ITEMS: NavItem[] = [
  {
    key: "body",
    icon: "🧍",
    label: "人体",
    title: "人体库：新建/绑定/导入导出可复用的 agent 定义（v2.1-L1）",
    apply: (store) => store.setView({ main: "body" }),
    isActive: (view) => view.main === "body",
  },
  {
    key: "studio",
    icon: "🧩",
    label: "部件",
    title: "部件工作室：浏览器内编写/构建/装载插件（创作）",
    // 工作室与右抽屉可同屏（spec §8.1），故不动 drawer，只切主区。
    apply: (store) => store.setView({ main: "studio" }),
    isActive: (view) => view.main === "studio",
  },
  {
    key: "canvas",
    icon: "🎛",
    label: "画布",
    title: "装配画布：接经络、保存 bindings（编排）",
    apply: (store) => store.setView({ main: "canvas" }),
    isActive: (view) => view.main === "canvas",
  },
  {
    key: "assembly",
    icon: "🫀",
    label: "装配树",
    title: "经络解剖图（只读，检查运行态）",
    apply: (store) => store.setView({ main: "assembly", drawer: "closed" }),
    isActive: (view) => view.main === "assembly",
  },
];

function NavButton({
  item,
  active,
  onNavigate,
}: {
  item: NavItem;
  active: boolean;
  onNavigate: () => void;
}) {
  return (
    <button
      type="button"
      title={item.title}
      className={`${styles.navItem} ${active ? styles.active : ""}`}
      onClick={onNavigate}
    >
      <span className={styles.navIcon}>{item.icon}</span>
      <span>{item.label}</span>
    </button>
  );
}

function NavGroup({
  heading,
  items,
  view,
  onNavigate,
}: {
  heading: string;
  items: NavItem[];
  view: { main: MainView; drawer: DrawerView };
  onNavigate: (item: NavItem) => void;
}) {
  return (
    <section className={styles.navGroup}>
      <h3 className={styles.navHeading}>{heading}</h3>
      {items.map((item) => (
        <NavButton
          key={item.key}
          item={item}
          active={item.isActive(view)}
          onNavigate={() => onNavigate(item)}
        />
      ))}
    </section>
  );
}

export function Sidebar({ onOpenSettings }: { onOpenSettings: () => void }) {
  const store = useStore();
  const state = useClientState(store);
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
          <span className={styles.brandSub}>经络装配工作台 · β4</span>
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
        <NavGroup
          heading="使用"
          items={USE_ITEMS}
          view={state.view}
          onNavigate={(item) => item.apply(store)}
        />
        <NavGroup
          heading="创作"
          items={CREATE_ITEMS}
          view={state.view}
          onNavigate={(item) => item.apply(store)}
        />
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
