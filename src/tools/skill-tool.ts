import type { SkillRegistry } from "../memory/skills/registry.js";
import type { ToolDefinition } from "./types.js";

/**
 * 模型调用 skill 工具时允许提交的原始输入。
 *
 * 这里把 name 保持为 unknown，而不是直接声明为 string，是因为工具参数来自模型，
 * 在进入具体工具前属于不可信外部输入。readSkillName() 会在运行时完成真正的类型和空值校验。
 */
export type SkillToolInput = { name?: unknown };

/**
 * 创建模型可调用的 skill 工具。
 *
 * Skill 和普通只读工具的区别：
 * - read_file 只是读取外部信息，不会改变模型的基础行为；
 * - skill 会替换当前活跃技能，使下一次模型调用看到不同的 system prompt。
 *
 * 因此这个工具虽然不写文件、不执行命令，仍然被标记为非只读操作，并通过
 * ToolExecutor 的 prepare → permission → commit 流程要求用户确认。
 *
 * 模块边界：
 * - 工具层只负责校验输入、准备确认信息和修改 SkillRegistry；
 * - 工具层不知道 AgentRuntime，也不直接重建 system prompt 或发送 UI 事件；
 * - commit 返回结构化 metadata，AgentRuntime 在边界上识别状态变化后完成 prompt 重建；
 * - runAgent 在下一 model round 前取得最新 system prompt，使技能在同一任务内立即生效。
 *
 * @param registry - bootstrap 创建并由 Skill Tool 与 AgentRuntime 共享的技能注册表
 * @returns 可以注册到 ToolRegistry 的内部工具定义
 */
export function createSkillTool(registry: SkillRegistry): ToolDefinition<SkillToolInput> {
  return {
    /** 模型生成 tool call 时使用的稳定工具名。 */
    name: "skill",

    /**
     * 暴露给模型的高层使用说明。
     * 可用技能的具体名称和使用场景由 system prompt 的 Available Skills 段提供，
     * 这里不重复拼接目录，避免工具 schema 和技能注册表内容出现两份真相来源。
     */
    description:
      "Load or unload task-specific guidance. You MUST load a matching available skill before performing specialized tasks such as code review, test writing, refactoring, or bug fixing. " +
      "Available skills and their use cases are listed in the system prompt. Pass a skill name to activate it, or name 'unload' to return to base behavior. Loading a skill replaces the current one.",

    /**
     * 给 LLM provider 的 JSON Schema。
     * v0.13 只支持一个 name 字段；arguments 等参数替换能力留给后续小版本。
     */
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Skill name to load, or 'unload' to deactivate the current skill.",
        },
      },
      required: ["name"],
    },

    // 激活技能会改变模型后续行为，不能因为“不写文件”就把它视为纯只读查询。
    // 标记为 false 后，默认 PermissionGate 会在真正 commit 前要求用户确认。
    isReadOnly: false,

    // 同一时刻只能有一个活跃技能。若并发执行两个 skill 调用，最终状态取决于完成顺序，
    // 会产生不确定结果，因此明确禁止把该工具当作可安全并发的操作。
    isConcurrencySafe: false,

    /**
     * prepare 阶段只做校验和确认材料准备，不能改变注册表状态。
     *
     * ToolExecutor 会在 prepare 返回后把 prompt 交给 PermissionGate；只有策略允许，
     * 或用户明确批准后，才会调用返回对象里的 commit()。
     */
    async prepare(input) {
      // 模型输入不可信，先归一化成经过校验的非空字符串。
      const name = readSkillName(input.name);

      // `unload` 是 v0.13 约定的保留动作名，不会被当成普通技能名称查找。
      if (name === "unload") {
        // prepare 阶段读取当前快照只用于生成更准确的确认信息，不在这里修改状态。
        const active = registry.getActive();

        return {
          /** CLI/TUI 用于展示的通用权限请求，由 Runtime 转发给具体交互入口。 */
          prompt: {
            toolName: "skill",
            message: active
              ? `Unload active skill "${active.name}" and return to base behavior?`
              : "No skill is active. Continue in base behavior?",
          },

          /**
           * 只有权限批准后才真正清空 activeSkill。
           * 即使当前没有活跃技能，unload 仍是安全的幂等操作，并返回一致的 metadata，
           * 让 Runtime 可以统一重建基础 system prompt。
           */
          async commit() {
            registry.unload();
            return {
              content: active
                ? `Skill unloaded: ${active.name}. Returning to base behavior.`
                : "No skill was active. Continuing in base behavior.",
              // metadata 不发送给模型，只供 harness 边界识别技能状态变化。
              metadata: { kind: "skill_unloaded" },
            };
          },
        };
      }

      // 在询问权限之前确认技能存在。不存在的名称会由 ToolExecutor 捕获并转换为
      // 错误 tool_result，不应该为了一个无法执行的动作打扰用户确认。
      const skill = registry.find(name);
      if (!skill) {
        throw new Error(`Skill not found: ${name}`);
      }

      // 告知用户本次加载是否会替换现有技能，使“只允许一个 active skill”的规则可见。
      const current = registry.getActive();
      const replacement = current ? ` This replaces active skill "${current.name}".` : "";

      return {
        prompt: {
          toolName: "skill",
          message: `Load skill "${name}": ${skill.description}.${replacement}`,
        },

        /**
         * 权限批准后的真正提交阶段。
         * registry.load() 会按需取得正文、校验非空、执行 16KB UTF-8 安全截断，
         * 并且只有全部成功后才原子替换当前活跃技能。
         */
        async commit() {
          const active = await registry.load(name);
          return {
            // 正文不会放进 tool_result；它会由 Runtime 作为 priority=300 system 段注入，
            // 从而维持“Skill 是行为指导，不是普通工具数据”的语义。
            content: `Loaded skill: ${active.name}. Follow its guidance for the current task.`,
            // Runtime 通过 kind/name 重建 system prompt，并发出 skillLoaded 事件。
            metadata: { kind: "skill_loaded", name: active.name },
          };
        },
      };
    },
  };
}

/**
 * 把模型生成的未知输入收窄为合法技能名字符串。
 *
 * 这里只验证“非空字符串”；技能是否存在以及名称是否符合注册规则由 SkillRegistry 负责。
 * 分层校验可以让本函数只处理工具输入形状，不重复领域层的名称规则。
 */
function readSkillName(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error("Skill name must be a non-empty string.");
  }

  // 去掉模型偶尔附带的首尾空格，避免有效名称因格式噪声查找失败。
  return value.trim();
}
