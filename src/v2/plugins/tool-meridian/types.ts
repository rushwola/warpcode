/**
 * 工具脉的形状定义（α3）。
 *
 * 分层纪律：ToolRiskLevel 放在 contract/qi.ts（投影事件载荷要引用它，contract 是
 * 最底层业务契约），本文件向下引用、不重复定义；工具脉内部的气视图 ToolTurnQi
 * 只在本插件内 cast，不给 contract 的 TurnQi 加字段（jingluo §5.6：核心气闭合，
 * 特性扩展走命名空间）。
 */
import type {
  JsonSchema,
  LlmToolCallContent,
  LlmToolDefinition,
} from "../../../llm/provider.js";
import type { ToolOutcome, ToolRiskLevel, TurnQi } from "../../contract/qi.js";
import type { ServiceLocator } from "../../kernel/index.js";

/** 工具 service key 的统一前缀；冒号后的部分必须与 ToolDefinition.name 逐字一致。 */
export const TOOL_SERVICE_PREFIX = "tool:";

/** 工具脉名（与 index.ts 的 defineMeridian 字面量单点对照）。 */
export const TOOL_MERIDIAN = "tool";

/**
 * 工具 execute 的返回形状。
 * 与 ToolOutcome 的区别：它不带 toolCallId/name——那两样由 harness 在 record 段
 * 按当前 tool_call 补齐，工具作者只需要关心正文与错误标志。
 */
export interface ToolResult {
  content: string;
  /** 业务失败（工具自己识别的错误）；抛异常由 guardedExecute 段另外归一化。 */
  isError?: boolean;
  metadata?: Record<string, unknown>;
}

/**
 * 工具执行上下文：execute 能拿到的全部 harness 设施。
 * - signal：turn 级 abort 信号，与模型流/权限回路共享同一个 AbortController；
 * - zang：绑定当前 turn 装配快照的定位器，工具经 inject 声明的依赖都已预热；
 * - turnId：工具需要按 turn 记账（读追踪、审计）时使用。
 */
export interface ToolExecuteContext {
  signal: AbortSignal;
  zang: ServiceLocator;
  turnId: string;
}

/**
 * 工具定义：注册为 `tool:<name>` 服务的实例形状，也是工具注册表枚举的条目。
 * 工具插件不直接碰经络/针——挂一个服务即完成工具接入，这是 DIY 工具的全部接触面。
 */
export interface ToolDefinition {
  /** 工具名；必须等于服务键的 `tool:` 后缀，registry 校验不一致即 loud fail。 */
  name: string;
  /** 模型可见的工具说明，随 schema 双轨投递（目录消息 + 协议 tools 字段）。 */
  description: string;
  /** JSON Schema 形状的入参声明；模型生成的 input 在执行前仍视为不可信数据。 */
  inputSchema: JsonSchema;
  /** 只读声明：true 时权限经默认放行（read_only），false 才可能触发询问。 */
  readOnly: boolean;
  /**
   * 可选风险分级：吃模型实际入参，产出四级 ToolRiskLevel。
   * 缺省策略由 guardedExecute 段兜底（只读→read_only，非只读→workspace_write 保守询问）。
   */
  classify?(input: unknown): ToolRiskLevel;
  /**
   * 可选：权限询问文案工厂。工具相关文案归工具（典型：bash 展示完整命令与风险说明），
   * 权限针不认识任何工具语法；缺省时针用工具名 + 入参 JSON 拼通用问句。
   * 只在真正要询问时（workspace_write / network_or_external）被调用，只读与硬拒路径不调。
   */
  describeConfirm?(input: unknown): { title: string; detail: string };
  execute(ctx: ToolExecuteContext, input: unknown): Promise<ToolResult>;
}

/**
 * 单次工具调用在工具脉内流动的状态（claim → guardedExecute → record 逐槽补全）。
 * 由 xing 桥接段在每个 tool_call 进入工具脉前重置，段体之间只经这一个对象交接。
 */
export interface ToolExecutionState {
  /** 当前处理的模型 tool_call 块（id/name/input 都以它为准）。 */
  call: LlmToolCallContent;
  /** claim 段的认领结果；未知工具时保持 undefined，由 outcome 里的错误标记跳过执行。 */
  tool?: ToolDefinition;
  /** 收口产物：claim（未知工具）/guardedExecute（正常或归一化错误）/权限针（短路拒绝）都可能写它。 */
  outcome?: ToolOutcome;
  /** guardedExecute 算出的风险分级，M4 权限针据此决策。 */
  risk?: ToolRiskLevel;
}

/**
 * 工具脉插件内部的气视图。
 * toolExecution 是普通可枚举字段（不用 symbol）：它是业务数据而非内核记账，
 * 且要随 qi 一起被桥接段反复重置；contract TurnQi 不声明它，cast 只发生在本插件内。
 */
export interface ToolTurnQi extends TurnQi {
  toolExecution: ToolExecutionState;
}

/** 工具注册表脏腑（service key："tools"）对外的窄接口。全部方法异步、每次现取快照。 */
export interface ToolRegistryZang {
  /** 当前装配里的全部工具（按 serviceKeys 枚举序），每次调用都是一次新快照查询。 */
  list(): Promise<ToolDefinition[]>;
  /** 按名取工具；未注册返回 undefined（不抛，由 claim 段转 Unknown tool 错误结果）。 */
  get(name: string): Promise<ToolDefinition | undefined>;
  /** 协议轨投影：只留模型需要知道的三个字段，execute/readOnly 等 harness 内部字段不外泄。 */
  schemas(): Promise<LlmToolDefinition[]>;
}
