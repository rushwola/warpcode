/**
 * sessions 脏腑（α2 内存版）。
 *
 * 按 turnId 累积 LlmMessage，供 fu 段落消息、REPL/测试回放读取。α2 不做落盘
 * （持久化在 RC1），进程退出即失；dispose 清空 Map 即可。
 */
import type { LlmMessage } from "../../../llm/provider.js";
import type { ServiceFactory } from "../../kernel/index.js";

/** sessions 对外窄接口：只暴露按 turn 读写，不泄漏内部 Map。 */
export interface SessionsZang {
  /** 追加消息；turnId 首次出现时自动建桶。 */
  append(turnId: string, message: LlmMessage): void;
  /** 取某 turn 的全部消息；未知 turn 返回空数组（不抛错，降低调用方防御成本）。 */
  getMessages(turnId: string): LlmMessage[];
  /** 当前已有消息的 turnId 列表，顺序即首次写入顺序。 */
  list(): string[];
}

export function createSessionsZang(): ServiceFactory<SessionsZang> {
  return () => {
    const turns = new Map<string, LlmMessage[]>();

    return {
      append(turnId, message) {
        const bucket = turns.get(turnId);
        if (bucket) bucket.push(message);
        else turns.set(turnId, [message]);
      },
      getMessages(turnId) {
        // 拷贝一份，避免调用方绕过 append 直接改动内部存储。
        return [...(turns.get(turnId) ?? [])];
      },
      list() {
        return [...turns.keys()];
      },
      // 具体实现自带生命周期钩子（不进窄接口）；插件 index 注册时经 dispose 选项调用。
      dispose() {
        turns.clear();
      },
    };
  };
}
