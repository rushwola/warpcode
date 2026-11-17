/**
 * 对话主视图（spec §8.3/§8.4）：消息流 + 权限卡 + 输入框。
 *
 * 数据全部来自 ClientState 折叠结果，本组件不持有业务状态，只有输入框草稿这一
 * 纯本地 UI 状态。模型 Markdown 经 renderMarkdown 消毒后才进 DOM（不可信数据硬边界）。
 * 输入框在连接未开 / _gap 重建期禁用——指令通道与事件通道同生，断线时发指令必失败。
 */
import { useEffect, useRef, useState } from "react";
import { useStore } from "../store-context.js";
import { useClientState } from "../lib/use-store.js";
import { useRegionFontScale } from "../lib/use-settings.js";
import { renderMarkdown } from "../lib/markdown.js";
import { ToolCard } from "../components/tool-card.js";
import { PermissionCard } from "../components/permission-card.js";
import { PluginSlotHost } from "../components/plugin-slot-host.js";
import { contentSignal, type ChatMessage } from "../lib/state.js";
import { formatFullTime, formatMessageTime } from "../lib/format-time.js";
import styles from "./chat-view.module.css";

/**
 * 单条消息（单栏时间线，dogfood 反馈改造）：所有消息锚定左边缘垂直排列，
 * 角色靠小号标签与块样式区分，不再用左右位置区分——长对话无需水平往返扫读。
 * user 纯文本（本地乐观插入，本就可信），assistant 走消毒 markdown。
 */
function MessageBubble({ message }: { message: ChatMessage }) {
  const isUser = message.role === "user";
  return (
    <div className={styles.row}>
      {/* 时间行：低存在感淡灰小字，短格式随日期跨度自动补月日/年份，悬停看完整秒级时间。 */}
      <div className={styles.timeRow}>
        <time dateTime={new Date(message.createdAt).toISOString()} title={formatFullTime(message.createdAt)}>
          {formatMessageTime(message.createdAt, Date.now())}
        </time>
      </div>
      <div
        className={`${styles.roleLabel} ${isUser ? styles.roleLabelUser : styles.roleLabelAssistant}`}
      >
        {isUser ? "你" : "助手"}
      </div>
      <div className={`${styles.bubble} ${isUser ? styles.userBubble : styles.assistantBubble}`}>
        {isUser ? (
          <div className={styles.userText}>{message.text}</div>
        ) : message.blocks.length === 0 ? (
          // 空 blocks：turn 刚起步（streaming 思考中）或纯终态无任何输出。
          <div className={styles.placeholder}>
            {message.status === "streaming" ? "思考中…" : "（无文本输出）"}
          </div>
        ) : (
          // 按 blocks 时间序渲染：text 块与工具卡交错，工具卡不再整体沉底。
          <div className={styles.blocks}>
            {message.blocks.map((block, index) =>
              block.kind === "text" ? (
                <div
                  key={`text-${index}`}
                  className={styles.markdown}
                  // renderMarkdown 内部经 DOMPurify 白名单消毒，模型输出不可信，禁止绕过。
                  dangerouslySetInnerHTML={{ __html: renderMarkdown(block.text) }}
                />
              ) : (
                <ToolCard
                  key={block.call.toolCallId}
                  call={block.call}
                  turnId={message.turnId}
                />
              ),
            )}
          </div>
        )}

        {message.usage ? (
          <div className={styles.usage}>
            tokens：入 {message.usage.inputTokens} / 出 {message.usage.outputTokens} / 合计{" "}
            {message.usage.totalTokens}
            {message.reason ? ` · 收尾：${message.reason}` : ""}
          </div>
        ) : null}
        {message.error ? (
          <div className={styles.error}>
            {message.error.name}: {message.error.message}
          </div>
        ) : null}
        {message.status === "aborted" ? <div className={styles.aborted}>（已中断）</div> : null}
      </div>
    </div>
  );
}

export function ChatView() {
  const store = useStore();
  const state = useClientState(store);
  const [draft, setDraft] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  // 输入区独立字号覆写点；本容器嵌套在 main 内，选"跟随"时删变量、自动继承主区档位。
  const composerRef = useRegionFontScale("composer");

  // 新消息/流式追加后贴底滚动；用户主动上翻看历史时不强制拽回（按距底阈值判断）。
  // 依赖 contentSignal 而非具体字段：assistant 消息已无顶层 text，且纯工具 turn
  // （只有 tool 块）也要能触发贴底。
  const lastMessage = state.messages[state.messages.length - 1];
  const lastSignal = lastMessage ? contentSignal(lastMessage) : 0;
  useEffect(() => {
    const container = scrollRef.current;
    if (!container) return;
    const nearBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight < 120;
    if (nearBottom) container.scrollTop = container.scrollHeight;
  }, [state.messages.length, lastSignal, state.permissions.length]);

  const inputDisabled = state.connection !== "open" || state.gapPending;

  const submit = () => {
    const text = draft.trim();
    if (!text || inputDisabled) return;
    setDraft("");
    void store.sendUserMessage(text);
  };

  return (
    <div className={styles.view}>
      <div className={styles.scroll} ref={scrollRef}>
        {state.messages.length === 0 ? (
          <div className={styles.empty}>
            <h2>Warpcode v2 · 经络观测台</h2>
            <p>在下方输入消息开始一个 turn。工具调用、权限询问与 token 用量都会在此实时呈现。</p>
          </div>
        ) : (
          state.messages.map((message) => <MessageBubble key={message.localId} message={message} />)
        )}

        {state.permissions.map((permission) => (
          <PermissionCard key={permission.requestId} permission={permission} />
        ))}

        <PluginSlotHost />
      </div>

      {state.transportError ? (
        <div className={styles.transportError} role="alert">
          <span title={state.transportError}>指令传输失败：{state.transportError}</span>
          <button type="button" onClick={() => store.clearTransportError()}>
            知道了
          </button>
        </div>
      ) : null}

      <div className={styles.composer} ref={composerRef}>
        <textarea
          className={styles.input}
          aria-label="消息输入框"
          placeholder={
            inputDisabled ? "连接未就绪，暂不能发送（重连中请稍候）…" : "输入消息，Enter 发送 / Shift+Enter 换行"
          }
          value={draft}
          disabled={inputDisabled}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            // IME 组合期（中文输入法选词）Enter 只确认组词，不触发发送。
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              submit();
            }
          }}
          rows={3}
        />
        <button
          type="button"
          className={styles.sendBtn}
          disabled={inputDisabled || draft.trim().length === 0}
          onClick={submit}
        >
          发送
        </button>
      </div>
    </div>
  );
}
