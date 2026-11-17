/**
 * 入口 → runtime 的指令集（判别联合）。
 *
 * 配对约定（stage §9.2）：
 * - turn 类指令（sendUserMessage/abortTurn）无应答事件，状态走 turn 生命周期事件；
 * - 查询类指令（pluginsList/configGet）自带 requestId，与 pluginList/configResult
 *   应答事件按 id 配对；
 * - 装配/配置写操作走专门指令，结果经投影事件或错误观察。
 */

/** 权限询问的三种应答：始终信任（写盘）/ 仅本次（不写盘）/ 拒绝。 */
export type PermissionResponse = "allow-always" | "allow-once" | "deny";

export type RuntimeCommand =
  | { kind: "sendUserMessage"; text: string }
  | { kind: "abortTurn" }
  | { kind: "respondPermission"; requestId: string; response: PermissionResponse }
  | { kind: "pluginsList"; requestId: string }
  | { kind: "pluginsReload"; name: string }
  | { kind: "configGet"; requestId: string; namespace: string }
  | { kind: "configSet"; namespace: string; key: string; value: unknown }
  // —— β2 观控（与 runtime/index.ts 的 dispatch case 同提交，switch 无 default，
  //    kind 先于 case 落地会成为静默吞指令窗口）——
  /**
   * 观控只读查询，四成员判别联合；回程统一走 debugResult 投影事件按 requestId 配对。
   * turnId 仅 messages 查询有意义，缺省取当前活动 turn。
   */
  | {
      kind: "debugQuery";
      requestId: string;
      query: "assembly" | "turnState" | "timeline" | "messages";
      turnId?: string;
    }
  /**
   * 载体中立的环回放：in-process 载体没有 WS，经本指令让 debug 脏腑把环形缓冲
   * 里 afterSeq 之后的帧在投影总线上重放一遍；起点已淘汰时回 debugResult 的
   * replayGap 信封，调用方改走快照重建（WS 侧等价物是 _gap 控制帧）。
   */
  | { kind: "eventsReplay"; requestId: string; afterSeq: number };
