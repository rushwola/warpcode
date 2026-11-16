/**
 * 投影事件表（α2 入口契约的业务事件）。
 *
 * 与内核 KernelEvents 分层：内核事件讲机制（plugin:xxx、service:xxx、meridian:xxx 一族），
 * 投影事件讲 turn 与产品语义。命名沿用 v1 runtime 词汇以降低迁移成本。
 *
 * 纪律（stage §9.1）：投影事件只向外、不回流——插件不许订阅业务事件来改气，
 * 要影响 turn 只能走穴道针；carrier 不做事件变形，原样投递。
 */
import type { LlmUsage } from "../../llm/provider.js";
import type { MountedInfo, TurnState, TypedEventBus } from "../kernel/index.js";
import type { ToolRiskLevel } from "./qi.js";

/** turn 正常收尾的原因；step-limit 表示触发空转保护。 */
export type TurnCompleteReason = "normal" | "step-limit";

/**
 * 权限询问的投影载荷（判别联合）。
 * α2 只有插件信任一类；α3 工具脉加入 tool_confirm，两者共用同一个 PermissionGate
 * 回路与 respondPermission 指令，靠 kind 区分渲染与文案。
 */
export type PermissionRequestedPayload =
  | {
      /** 入口应答时原样带回的配对 id。 */
      requestId: string;
      kind: "plugin_trust";
      /** 待确认的插件名。 */
      plugin: string;
      /** 待确认代码的构建产物 hash（sha256，绑定实际执行的 bundle 而非入口源文件）。 */
      hash: string;
    }
  | {
      requestId: string;
      kind: "tool_confirm";
      /** 待确认的工具名（如 bash）。 */
      tool: string;
      /** 权限经算出的风险分级，UI 据此选择提示样式。 */
      risk: Extract<ToolRiskLevel, "workspace_write" | "network_or_external">;
      /** 问句标题（短）。 */
      title: string;
      /** 问句详情（如完整 bash 命令）。 */
      detail: string;
    };

/**
 * α2 最小投影事件集（β2 观控目录定稿时可能改名，测试断言集中在本包）。
 * payload 一律用对象形态（区别于 v1 部分元组形态），便于 β2 HTTP/WS 序列化演进。
 */
export interface ProjectionEvents extends Record<string, unknown> {
  // —— turn 生命周期 ——
  turnStarted: { turnId: string };
  textDelta: { text: string };
  usage: { usage: LlmUsage };
  turnComplete: { turnId: string; reason: TurnCompleteReason };
  turnAborted: { turnId: string };
  turnError: { turnId: string; error: unknown };
  statusChanged: { state: TurnState };
  // —— 工具脉（α3）——
  /** 工具脉 claim 段认领到工具、即将进入 guardedExecute 时投影。 */
  toolCallStarted: { toolCallId: string; name: string };
  /**
   * 单次工具调用收口（含拒绝/未知工具/异常归一化）。载荷不带正文：
   * 完整内容在 sessions 桶可查，事件通道只传 UI 卡片所需的最小字段，保持 WS 帧小尺寸。
   */
  toolCallFinished: {
    toolCallId: string;
    name: string;
    isError: boolean;
    /** 脱敏截断后的正文规模（字节数按字符串 length 估算，不做 Buffer 编码）。 */
    outputBytes: number;
    redacted: boolean;
    truncated: boolean;
  };
  // —— 权限回路 ——
  permissionRequested: PermissionRequestedPayload;
  // —— 装配（loader）——
  pluginLoaded: { name: string; ref: string };
  pluginUnloaded: { name: string; ref: string };
  pluginLoadError: { name?: string; message: string };
  pluginTrustDenied: { name?: string; message: string };
  /** 查询类指令的应答：与 pluginsList 指令的 requestId 配对。 */
  pluginList: { requestId: string; plugins: MountedInfo[] };
  // —— 配置 ——
  configChanged: { namespace: string };
  /** 查询类指令的应答：与 configGet 指令的 requestId 配对。 */
  configResult: { requestId: string; values: Record<string, unknown> };
}

/**
 * 投影总线实例类型。
 *
 * 内核的 ctx.emit 只接受 KernelEvents（机制事件），业务投影无处可发，
 * 因此宿主另建一个 TypedEventBus<ProjectionEvents>，作为机制脏腑 `projection`
 * 注册，段体经 qi.zang.projection.emit(...) 发射。复用内核泛型总线保证
 * "订阅者异常不回抛发射方"的流外隔离语义。
 */
export type ProjectionBus = TypedEventBus<ProjectionEvents>;
