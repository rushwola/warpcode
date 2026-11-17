/**
 * turn 时间线（spec §8.3）：段耗时瀑布 + 工具运行标红 + token 汇总。
 *
 * 数据来自 turnTimeline 投影（timing 聚合器在根中脉 run:end 发射），
 * 挂载时的 timeline 快照补齐"打开客户端之前"的最近 10 个 turn。
 * 条宽度按单条记录内最大段耗时归一——跨 turn 不比绝对长度，只看内部结构。
 */
import { useStore } from "../store-context.js";
import { useClientState } from "../lib/use-store.js";
import type { TimelineRecord } from "../lib/contract.js";
import styles from "./timeline-view.module.css";

function SegmentBar({
  label,
  durationMs,
  maxMs,
}: {
  label: string;
  durationMs: number;
  maxMs: number;
}) {
  // 最小 4% 宽度保证零耗时/亚毫秒段也可见；上限 100%。
  const width = maxMs <= 0 ? 4 : Math.max(4, Math.min(100, (durationMs / maxMs) * 100));
  return (
    <div className={styles.barRow} title={`${label} · ${durationMs}ms`}>
      <span className={styles.barLabel}>{label}</span>
      <span className={styles.barTrack}>
        <span className={styles.barFill} style={{ width: `${width}%` }} />
      </span>
      <span className={styles.barMs}>{durationMs}ms</span>
    </div>
  );
}

function TimelineCard({ record }: { record: TimelineRecord }) {
  const maxMs = record.segments.reduce((max, item) => Math.max(max, item.durationMs), 0);
  return (
    <section className={styles.card}>
      <header className={styles.cardHeader} title={record.turnId}>
        turn <code>{record.turnId.slice(0, 12)}</code>
      </header>

      <div className={styles.sectionTitle}>经络段</div>
      {record.segments.length === 0 ? (
        <div className={styles.miniEmpty}>无段记录</div>
      ) : (
        record.segments.map((segment, index) => (
          <SegmentBar
            key={`${segment.meridian}.${segment.slot}-${index}`}
            label={`${segment.meridian} / ${segment.slot}`}
            durationMs={segment.durationMs}
            maxMs={maxMs}
          />
        ))
      )}

      <div className={styles.sectionTitle}>工具运行</div>
      {record.toolRuns.length === 0 ? (
        <div className={styles.miniEmpty}>本 turn 无工具调用</div>
      ) : (
        record.toolRuns.map((tool, index) => (
          <div key={`${tool.name}-${index}`} className={styles.toolRow}>
            <span className={styles.toolName} data-error={tool.isError || undefined}>
              {tool.name}
            </span>
            <span className={styles.toolMs}>{tool.durationMs}ms</span>
          </div>
        ))
      )}

      {record.usage ? (
        <footer className={styles.usage}>
          tokens：入 {record.usage.inputTokens} / 出 {record.usage.outputTokens} / 合计{" "}
          {record.usage.totalTokens}
        </footer>
      ) : null}
    </section>
  );
}

export function TimelineView() {
  const store = useStore();
  const state = useClientState(store);

  if (!state.observabilityAvailable) {
    return (
      <div className={styles.empty}>
        观测人体未装载
        <p>timing 聚合器随 observability 插件提供，缺席时没有时间线数据。</p>
      </div>
    );
  }
  if (state.timelines.length === 0) {
    return <div className={styles.empty}>尚无 turn 时间线——完成一个 turn 后此处出现瀑布图。</div>;
  }

  // 最新 turn 排最前：timeline 快照按发射顺序累积，展示反转即可，不改 state。
  return (
    <div className={styles.view}>
      {[...state.timelines].reverse().map((record) => (
        <TimelineCard key={record.turnId} record={record} />
      ))}
    </div>
  );
}
