/**
 * 工具卡槽位注册表（spec §8.3）。
 *
 * 注册表而非巨型 switch：β2 内置 read_file / bash 两张专卡 + 通用兜底，
 * β3 的插件 UI 模型可以照同一接缝注册自己的卡片，不必改对话流代码。
 * 卡片默认只显示事件通道给的摘要（名称/成败/规模），点击才发 debugQuery:messages
 * 懒展开正文——事件帧刻意不带正文以保持 WS 小帧。
 */
import { useState, type ReactNode } from "react";
import type { ToolCallView } from "../lib/state.js";
import { useStore } from "../store-context.js";
import styles from "./tool-card.module.css";

interface ToolCardProps {
  call: ToolCallView;
  turnId?: string;
}

type ToolCardRenderer = (props: ToolCardProps) => ReactNode;

/** 工具名 → 专卡渲染器；未命中走 generic 兜底。 */
const registry = new Map<string, ToolCardRenderer>();

/** 注册/覆盖专卡槽位（β2 仅内置调用，β3 开放给插件 UI）。 */
export function registerToolCard(name: string, renderer: ToolCardRenderer): void {
  registry.set(name, renderer);
}

function statusLabel(call: ToolCallView): string {
  if (call.status === "running") return "运行中…";
  return call.isError ? "失败" : "完成";
}

function GenericCard({ call }: ToolCardProps) {
  return (
    <span className={styles.summary}>
      <strong>{call.name}</strong>
      <span className={styles.status} data-error={call.isError || undefined}>
        {statusLabel(call)}
      </span>
      {typeof call.outputBytes === "number" ? (
        <span className={styles.bytes}>{call.outputBytes} B</span>
      ) : null}
      {call.redacted ? <span className={styles.flag}>已脱敏</span> : null}
      {call.truncated ? <span className={styles.flag}>已截断</span> : null}
    </span>
  );
}

/** read_file 专卡：正文以等宽块展示，突出路径型工具的可读性。 */
function ReadFileCard(props: ToolCardProps) {
  return <GenericCard {...props} />;
}

/** bash 专卡：β2 与通用卡同构占位，β3 再补命令高亮/退出码专色。 */
function BashCard(props: ToolCardProps) {
  return <GenericCard {...props} />;
}

registerToolCard("read_file", ReadFileCard);
registerToolCard("bash", BashCard);

/**
 * 懒展开区：detail 是 debugQuery:messages 找到的 tool_result 块。
 * expanded 是纯本地 UI 态（不进 store、不持久化）：收起只隐藏不丢缓存，
 * 再次展开时 detail 已在 store 里，零网络请求。
 */
function ToolDetail({ call, expanded }: { call: ToolCallView; expanded: boolean }) {
  if (!expanded) {
    return <span className={styles.expandHint}>▸ 点击展开正文</span>;
  }
  if (call.detail === undefined) {
    // 已展开但快照还没回来：查询在途，给明确的加载态而不是还显示"点击展开"。
    return <span className={styles.expandHint}>正文加载中…</span>;
  }
  if (call.detail === null) {
    return <span className={styles.expandHint}>正文不可用（可能已滚出会话）</span>;
  }
  const record = call.detail as { content?: unknown; isError?: boolean; metadata?: unknown };
  return (
    <>
      <pre className={styles.detail} data-error={record.isError || undefined}>
        {typeof record.content === "string" ? record.content : JSON.stringify(record.content, null, 2)}
      </pre>
      <span className={styles.expandHint}>▾ 点击收起</span>
    </>
  );
}

export function ToolCard({ call, turnId }: ToolCardProps) {
  const store = useStore();
  const renderer = registry.get(call.name) ?? GenericCard;
  // 展开/收起是卡片自己的临时 UI 态：同一条 toolCall 重渲染（流式帧持续到达）保持身份，
  // useState 不会丢；刷新页面后本就没有会话记忆（β2 边界），无需持久化。
  const [expanded, setExpanded] = useState(false);

  return (
    <button
      type="button"
      className={styles.card}
      aria-expanded={expanded}
      onClick={() => {
        if (expanded) {
          // 收起：不动 store 里的 detail 缓存，再展开即时显示、不重复 debugQuery。
          setExpanded(false);
          return;
        }
        setExpanded(true);
        // 仅首次展开且从未拉取过时发查询；在途/已缓存都不重复请求。
        if (call.detail === undefined) void store.expandTool(call.toolCallId, turnId);
      }}
    >
      {renderer({ call, turnId })}
      <ToolDetail call={call} expanded={expanded} />
    </button>
  );
}
