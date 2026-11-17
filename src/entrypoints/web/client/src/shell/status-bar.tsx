/**
 * 底栏：连接灯、turn 状态灯、_gap 红态提示与"刷新失忆"边界标注（spec §8.6）。
 * 各 UI 只订阅状态不推导状态——状态唯一真相源是 runtime 经投影事件折叠出的 ClientState。
 */
import { useStore } from "../store-context.js";
import { useClientState } from "../lib/use-store.js";
import styles from "./status-bar.module.css";

export function StatusBar() {
  const store = useStore();
  const state = useClientState(store);

  return (
    <footer className={styles.bar}>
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
