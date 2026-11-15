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
  | { kind: "configSet"; namespace: string; key: string; value: unknown };
