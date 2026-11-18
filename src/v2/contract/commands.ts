/**
 * 入口 → runtime 的指令集（判别联合）。
 *
 * 配对约定（stage §9.2）：
 * - turn 类指令（sendUserMessage/abortTurn）无应答事件，状态走 turn 生命周期事件；
 * - 查询类指令（pluginsList/configGet/pluginsBuild/configNamespaces）自带 requestId，
 *   与 pluginList/configResult/pluginBuildResult 应答事件按 id 配对；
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
  // —— β3 浏览器编程（与 runtime/index.ts 的 dispatch case 同提交，switch 无 default；
  //    M0 先落类型，M2 关闭静默窗口，kind 先于 case 落地会成为静默吞指令窗口）——
  /** 运行时挂载清单项（含 enabled:false 登记项）；效果走 pluginLoaded 投影。 */
  | { kind: "pluginsMount"; name: string }
  /** 运行时卸载；描述符保留，可再次 mount；效果走 pluginUnloaded 投影。 */
  | { kind: "pluginsUnmount"; name: string }
  /** 只构建不装载的检查；回程走 pluginBuildResult 事件按 requestId 配对。 */
  | { kind: "pluginsBuild"; requestId: string; name: string }
  // —— β4.0 创作/编排分离（与 runtime/index.ts 的 dispatch case 同提交）——
  /** 把磁盘上已存在的草稿插件登记进 assembly.jsonc（显式编排，幂等）。 */
  | { kind: "pluginsJoin"; name: string }
  /** 只移除清单条目、保留磁盘目录；挂载态由脏腑拒绝（409）。 */
  | { kind: "pluginsLeave"; name: string }
  /** 枚举 config 脏腑的 namespace；回程复用 configResult（namespaces 字段）配对。 */
  | { kind: "configNamespaces"; requestId: string }
  // —— β4 装配工作台（与 runtime/index.ts 的 dispatch case 同提交）——
  /** 查询可拖拽素材目录；回程走 materialsResult 事件按 requestId 配对。 */
  | { kind: "materialsQuery"; requestId: string }
  /**
   * 画布整体保存：携带完整三段，服务端权威校验后 AST 写盘并全量重装载，
   * 成功广播 assemblySaved；校验失败整单拒绝并回带 JSON path 错误。
   */
  | {
      kind: "assemblySave";
      plugins: Array<{ ref: string; enabled?: boolean }>;
      meridians: unknown[];
      bindings: unknown[];
    }
  /** 列出可用装配模板（empty / builtin-body）；回程走 templateListResult 配对。 */
  | { kind: "assemblyTemplateList"; requestId: string }
  /** 应用模板：整体替换清单，随后调用方触发全量重装载。 */
  | { kind: "assemblyTemplateApply"; template: string }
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
