/**
 * update_todo 工具的描述和使用教育文案。
 *
 * 参考 Claude Code 的 TodoWriteTool/prompt.ts，翻译成中文并适配 LoopForge 语境。
 *
 * 设计原则：
 * - 教模型"什么时候该用 / 什么时候不该用"，而不是依赖用户显式开关
 * - 明确 content / activeForm / status 的语义
 * - 给出正反例，减少模型误用
 */

/**
 * 短描述，注入到 ToolDefinition.description。
 *
 * 模型在 tool schema 列表中最先看到这段文字，需要简明扼要地说明用途。
 */
export const TODO_TOOL_DESCRIPTION = `更新当前会话的 todo 列表，用于追踪多步任务进度。

主动使用这个工具：当任务需要 3 步或以上、用户给出多个任务、或用户明确要求追踪进度时。
总是同时提供 content（祈使句）和 activeForm（现在进行时）两种描述。
任何时候至多一个任务处于 in_progress 状态。完成任务后立即标记为 completed。
不要在单一简单任务、纯聊天、或 3 步以内的琐碎操作上使用。`;

/**
 * Todo 项三种状态的中文说明，用于 system prompt 教育。
 */
export const TODO_STATUS_GUIDE = `## Todo 任务状态

- pending：未开始
- in_progress：正在进行（任何时候只能有一个任务处于此状态）
- completed：已完成

content 使用祈使句（如 "分析项目结构"），activeForm 使用现在进行时（如 "正在分析项目结构"）。`;

/**
 * 何时使用 / 何时不使用的详细说明。
 *
 * 注意：v0.9 把详细引导直接放进 tool description，而不是单独塞 system prompt，
 * 因为模型看 tool schema 时注意力最集中。这段文字通过在 tool.description 中
 * 拼接 TODO_TOOL_DESCRIPTION + TODO_USAGE_GUIDE 实现。
 */
export const TODO_USAGE_GUIDE = `## 何时使用这个工具

主动使用的场景：
1. 复杂多步任务（3 步或以上）
2. 用户同时提出多个任务（列表或逗号分隔）
3. 用户明确要求使用 todo 列表
4. 收到新指令后立即拆解用户需求
5. 开始某个任务时（把它标为 in_progress）
6. 完成任务后立即标为 completed，然后开始下一个

## 何时不用

- 单一简单任务（一步就能完成）
- 纯聊天或信息查询
- 3 步以内的琐碎操作

## 例子

应该用：用户说"帮我实现登录功能，记得跑测试"
→ 创建 todo：
  1. 分析现有 auth 代码 (activeForm: "分析现有 auth 代码")
  2. 设计登录流程 (activeForm: "设计登录流程")
  3. 修改登录相关文件 (activeForm: "修改登录相关文件")
  4. 添加 JWT 处理 (activeForm: "添加 JWT 处理")
  5. 运行测试验证 (activeForm: "运行测试验证")

不应该用：用户问"今天几号？"
→ 这是纯信息查询，一步就能回答，不需要 todo。`;

/**
 * 合并后的完整工具描述，传给 ToolDefinition.description。
 */
export const TODO_FULL_DESCRIPTION = [
  TODO_TOOL_DESCRIPTION,
  "",
  TODO_STATUS_GUIDE,
  "",
  TODO_USAGE_GUIDE,
].join("\n");
