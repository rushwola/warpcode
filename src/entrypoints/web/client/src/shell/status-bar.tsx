/**
 * 底栏：观测抽屉全局开关、连接灯、turn 状态灯、_gap 红态提示与"刷新失忆"边界标注。
 * 各 UI 只订阅状态不推导状态——状态唯一真相源是 runtime 经投影事件折叠出的 ClientState。
 */
import { useStore } from "../store-context.js";
import { useClientState } from "../lib/use-store.js";
import styles from "./status-bar.module.css";

export function StatusBar() {
  const store = useStore();
  const state = useClientState(store);

  // C1 信息架构：事件流/时间线/插件是对话与工作台的附属观测抽屉（drawer），
  // 不再占用侧栏顶级导航；开关放在全局底栏，任何主视图都能唤起。
  const drawerOpen = state.view.drawer !== "closed";
  // 装配树全屏独占、不渲染 Drawer（App 已保证），开关在此视图禁用并说明原因。
  const drawerUnsupported = state.view.main === "assembly";

  return (
    <footer className={styles.bar}>
      <button
        type="button"
        className={`${styles.observeBtn} ${drawerOpen ? styles.observeActive : ""}`}
        title={
          drawerUnsupported
            ? "装配树全屏独占，请切到对话/部件/画布后再开观测抽屉"
            : "打开事件流 / 时间线 / 插件观测抽屉"
        }
        aria-pressed={drawerOpen}
        disabled={drawerUnsupported}
        onClick={() =>
          store.setView({ drawer: drawerOpen ? "closed" : "events" })
        }
      >
        📡 观测
      </button>
      <span className={styles.group}>
        <span className={`${styles.light} ${styles[state.connection]}`} />
        <span>连接：{connectionLabel(state.connection)}</span>
      </span>
      <span className={styles.group}>
        <span className={`${styles.light} ${styles.turn} ${styles[state.turn.state] ?? ""}`} />
        <span>turn：{turnLabel(state.turn.state)}</span>
      </span>
      {state.gapPending ? <span className={styles.gap}>事件缺口 · 快照重建中…</span> : null}
      {state.transportError ? (
        <span className={styles.error} title={state.transportError}>
          ⚠ {state.transportError}
        </span>
      ) : null}
      <span className={styles.amnesia}>β2 不保留跨刷新会话</span>
    </footer>
  );
}

function connectionLabel(status: string): string {
  switch (status) {
    case "open":
      return "已连接";
    case "connecting":
      return "连接中";
    case "closed":
      return "已断开";
    default:
      return status;
  }
}

function turnLabel(state: string): string {
  switch (state) {
    case "idle":
      return "空闲";
    case "running":
      return "运行中";
    case "waiting_permission":
      return "等待授权";
    case "aborting":
      return "中断中";
    case "error":
      return "出错";
    case "done":
      return "完成";
    default:
      return "未知";
  }
}
