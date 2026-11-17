/**
 * 事件流 tail（spec §8.3）：投影总线近 200 行的留痕面。
 *
 * - tail 折叠在 reducer（TAIL_LIMIT 丢老行），本组件只做过滤与展示；
 * - segment* 高频帧默认折叠成单行（不展开 payload），需要时手动展开；
 * - 暂停只冻结"入列"（reducer 侧 tailPaused），不影响聊天等其他面的折叠；
 * - 无观测人体时给空态：对话面照常工作，只是没有事件留痕。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../store-context.js";
import { useClientState } from "../lib/use-store.js";
import type { EventTailRow } from "../lib/state.js";
import styles from "./event-tail.module.css";

type LevelFilter = "all" | "debug" | "info" | "warn" | "error";

/** 取 logEntry 载荷里的 level；非日志帧返回 null（级别过滤不适用）。 */
function rowLevel(row: EventTailRow): string | null {
  if (row.event !== "logEntry") return null;
  const level = (row.payload as { level?: unknown } | null)?.level;
  return typeof level === "string" ? level : null;
}

function isSegmentRow(row: EventTailRow): boolean {
  return row.event === "segmentEnter" || row.event === "segmentLeave";
}

function Row({ row }: { row: EventTailRow }) {
  const segment = isSegmentRow(row);
  return (
    <div className={`${styles.row} ${segment ? styles.segment : ""}`}>
      <details className={styles.details} open={!segment ? undefined : false}>
        <summary className={styles.summary}>
          <span className={styles.seq}>{row.seq > 0 ? `#${row.seq}` : "·"}</span>
          <span className={styles.name}>{row.event}</span>
          {segment ? <span className={styles.folded}>折叠</span> : null}
        </summary>
        <pre className={styles.payload}>{JSON.stringify(row.payload, null, 2)}</pre>
      </details>
    </div>
  );
}

export function EventTail() {
  const store = useStore();
  const state = useClientState(store);
  const [nameFilter, setNameFilter] = useState("");
  const [levelFilter, setLevelFilter] = useState<LevelFilter>("all");
  const scrollRef = useRef<HTMLDivElement>(null);

  const rows = useMemo(() => {
    const needle = nameFilter.trim().toLowerCase();
    return state.tail.filter((row) => {
      if (needle && !row.event.toLowerCase().includes(needle)) return false;
      if (levelFilter !== "all") {
        // 选了具体级别时只留匹配的 logEntry，其余帧全部隐藏。
        return rowLevel(row) === levelFilter;
      }
      return true;
    });
  }, [state.tail, nameFilter, levelFilter]);

  // 新行贴底；暂停态不滚动（用户正在检视旧帧）。
  useEffect(() => {
    const container = scrollRef.current;
    if (!container || state.tailPaused) return;
    container.scrollTop = container.scrollHeight;
  }, [state.tail.length, state.tailPaused]);

  if (!state.observabilityAvailable) {
    return (
      <div className={styles.empty}>
        观测人体未装载
        <p>当前装配没有 observability 插件，事件流不可用；对话与工具回路不受影响。</p>
      </div>
    );
  }

  return (
    <div className={styles.view}>
      <div className={styles.toolbar}>
        <input
          className={styles.filterInput}
          placeholder="按事件名过滤…"
          value={nameFilter}
          onChange={(event) => setNameFilter(event.target.value)}
        />
        <select
          className={styles.levelSelect}
          value={levelFilter}
          onChange={(event) => setLevelFilter(event.target.value as LevelFilter)}
        >
          <option value="all">全部级别</option>
          <option value="debug">debug</option>
          <option value="info">info</option>
          <option value="warn">warn</option>
          <option value="error">error</option>
        </select>
        <button
          type="button"
          className={`${styles.pauseBtn} ${state.tailPaused ? styles.paused : ""}`}
          title="暂停后新事件不进入 tail，恢复后继续"
          onClick={() => store.setTailPaused(!state.tailPaused)}
        >
          {state.tailPaused ? "▶ 继续" : "⏸ 暂停"}
        </button>
      </div>

      <div className={styles.scroll} ref={scrollRef}>
        {rows.length === 0 ? (
          <div className={styles.empty}>
            {state.tail.length === 0 ? "尚无事件——发一条消息触发 turn。" : "当前过滤条件下没有匹配行。"}
          </div>
        ) : (
          rows.map((row, index) => <Row key={`${row.seq}-${index}`} row={row} />)
        )}
      </div>

      <div className={styles.footer}>
        {state.tailPaused ? "tail 已暂停，新事件暂不入列" : `近 ${state.tail.length} 行（上限 200）`}
      </div>
    </div>
  );
}
