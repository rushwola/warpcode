/**
 * 工具注册表脏腑（service key："tools"）。
 *
 * 工具不是自己登记到一张独立表里，而是以 `tool:<name>` 普通服务的身份存在于内核
 * 服务注册表——本脏腑只是一个"枚举视图"：经 M1 新增的 kernel.serviceKeys() 扫前缀、
 * 预热、解析、形状校验，产出 ToolDefinition 列表。这样工具插件的装载/热替换/卸载
 * 完全复用 α1 服务机制，工具脉自己不持有任何工具实例缓存（红线：reload 后下一 turn
 * 必须立刻看到新版本，缓存实例会把热替换吃掉）。
 *
 * 句柄纪律：每次方法调用自取 snapshot、finally release；registry 闭包持 kernel
 * 句柄而非某个长生命快照，与 turn-runner 的注入模式一致。
 */
import type { LlmToolDefinition } from "../../../llm/provider.js";
import type { Kernel, ServiceFactory } from "../../kernel/index.js";
import {
  TOOL_SERVICE_PREFIX,
} from "./types.js";
import type { ToolDefinition, ToolRegistryZang } from "./types.js";

/**
 * 校验一个服务实例是不是合法 ToolDefinition。
 * 装配错误在第一次枚举时 loud fail（而不是等模型调到这个工具才炸），
 * 让 DIY 工具作者在 turn 开始前就拿到可定位的报错。
 */
function validateTool(key: string, instance: unknown): ToolDefinition {
  const expectedName = key.slice(TOOL_SERVICE_PREFIX.length);
  if (!instance || typeof instance !== "object") {
    throw new Error(`工具服务 "${key}" 的实例不是对象，无法装配为 ToolDefinition`);
  }
  const candidate = instance as Partial<ToolDefinition>;
  if (
    typeof candidate.name !== "string" ||
    typeof candidate.description !== "string" ||
    !candidate.inputSchema ||
    typeof candidate.inputSchema !== "object" ||
    typeof candidate.execute !== "function"
  ) {
    throw new Error(
      `工具服务 "${key}" 形状非法：ToolDefinition 需要字符串 name/description、对象 inputSchema 与函数 execute`,
    );
  }
  if (candidate.name !== expectedName) {
    throw new Error(
      `工具服务 "${key}" 的定义名 "${candidate.name}" 与服务键后缀 "${expectedName}" 不一致`,
    );
  }
  if (typeof candidate.readOnly !== "boolean") {
    throw new Error(`工具 "${candidate.name}" 缺少布尔 readOnly 声明（权限经的默认放行依据）`);
  }
  if (candidate.classify !== undefined && typeof candidate.classify !== "function") {
    throw new Error(`工具 "${candidate.name}" 的 classify 必须是函数，或直接省略`);
  }
  return candidate as ToolDefinition;
}

/** 投影成协议轨的 LlmToolDefinition：剥掉 execute/readOnly/classify 等 harness 内部字段。 */
function toLlmToolDefinition(tool: ToolDefinition): LlmToolDefinition {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  };
}

export function createToolRegistryZang(kernel: Kernel): ServiceFactory<ToolRegistryZang> {
  return () => {
    /**
     * 单次枚举的完整流程：活表扫前缀 → 预热触发懒构造 → turn 安全快照定位实例 → 校验。
     * 不缓存任何返回值：三个公开方法各自调一次，看到的永远是调用时刻的活表版本。
     */
    async function collect(): Promise<ToolDefinition[]> {
      const keys = kernel.serviceKeys().filter((key) => key.startsWith(TOOL_SERVICE_PREFIX));
      if (keys.length === 0) return [];

      // preheat 用一次性快照构造实例（含 inject 依赖的拓扑构造），构造结果缓存在
      // record 上；下面的 turn 句柄快照读到的是同一批单例。
      await kernel.preheat(...keys);

      const handle = kernel.snapshot();
      try {
        const tools: ToolDefinition[] = [];
        for (const key of keys) {
          // locator 下标读：未构造会 loud fail，但 preheat 刚保证过这些 key 已 active。
          const instance = handle.zang[key];
          tools.push(validateTool(key, instance));
        }
        return tools;
      } finally {
        // 句柄必须释放：否则被替换的旧工具 record 的 dependents 永远排不空，dispose 挂死。
        handle.release();
      }
    }

    return {
      list: () => collect(),
      async get(name) {
        const all = await collect();
        return all.find((tool) => tool.name === name);
      },
      async schemas() {
        const all = await collect();
        return all.map(toLlmToolDefinition);
      },
    };
  };
}
