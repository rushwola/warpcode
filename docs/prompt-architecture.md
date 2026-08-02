> 对应版本：v0.17

# AgentLoom 提示词架构

本文档规定 AgentLoom 中各类提示词的放置位置和分工，作为实现新工具、新阶段功能时的参考。目标是：**在保持模型遵循度的前提下，避免 system prompt 膨胀、减少 token 浪费、保持提示词可维护。**

## 核心原则：就近放置

指令越靠近模型的决策点，被遵循的概率越高。这是 LLM 注意力规律决定的——上下文开头的 system prompt 和决策点之间隔了几十轮对话、上千个 token 时，模型大概率已经"忘了"具体规则。

因此，不同粒度的规则应该放在不同的载体里，而不是全部塞进 system prompt。

## 三种提示词载体

AgentLoom 的提示词通过三种载体发给模型，它们各有分工。

### 1. System Prompt（全局系统提示）

**位置**：[src/cli/repl.ts](../src/cli/repl.ts) 的 `buildSystemMessage()` 函数，会话启动时构建一次，整个会话不变。

**特点**：
- 稳定性：整个会话不变，天然命中 prompt caching 前缀缓存
- 全局可见：模型每轮对话都看得到
- 距离最远：离具体决策点（调用工具）最远，被遵循的概率最低

**放什么**：
- Agent 身份和核心行为准则（"你是 AgentLoom，一个本地编程 agent"）
- 跨工具的通用规则（"路径是相对于 workspace root 的"、"无法访问 workspace 外的文件"、"被拒绝的命令不要重试"）
- 工具能力概览（"你有 read_file/edit_file/bash 等工具"）——具体用法不在这里说

**不放什么**：
- 具体工具的使用细节（应该在 tool.description 里）
- 场景化的操作指引（"git 提交前要先看 diff"属于 bash 工具的使用规范）
- 会动态变化的信息（todo 列表、当前目录、可用的 CLI 工具）

**正面例子**（当前 system prompt 里的内容）：
> "You can run shell commands in the workspace root using bash. Commands are classified by risk: dangerous ones are denied outright; network/external ones require confirmation. Do not retry a denied command."

**反面例子**（不应该放）：
> "使用 bash 做 git 操作时，必须先 git status 再 git diff、commit message 用中文、不要 push --force、gh 可用时可以创建 PR..."

这些是 bash 工具的使用规则，应该放在 bash 的 description 里。

### 2. Tool Description（工具描述）

**位置**：每个 ToolDefinition 的 `description` 字段，以及 tool schema 中字段的 `description`。

**特点**：
- 就近放置：模型在"决定是否调用这个工具、怎么传参"的时候才看到
- 工具专属：只描述当前工具的使用方式，不干扰其他工具
- 可动态拼接：可以在注册工具时根据环境检测结果组装（比如检测到 `gh` 才加 PR 创建指引）
- 不命中前缀缓存：每次 LLM 调用都会看到 tool schema，但 tool schema 本身在整个会话内是稳定的（除了动态拼接部分）

**放什么**：
- 工具的用途（"这个工具是干什么的"）
- 具体参数说明
- 使用这个工具时的**场景化操作规范**（bash 工具里的 git 指引、edit_file 里的"先读再改"规则）
- 常见错误和反例（update_todo 里的"简单任务不要用"）
- 条件性能力（检测到 gh CLI 时告知可用 `gh pr create`）

**不放什么**：
- 跨工具通用规则（已经在 system prompt 里了）
- 和这个工具无关的其他工具的用法
- 会随对话变化的动态信息（当前 todos、上下文裁剪警告）

**例子**：

update_todo 的 description 里包含"什么时候用/什么时候不用/正反例/状态含义"——这些是用 update_todo 时才需要知道的，不应该出现在 system prompt 里污染不相关的对话。

bash 工具未来加 git 操作指引时，直接在 bash 的 description 里追加即可，不用改 system prompt。

### 3. 动态注入消息（Dynamic Injection）

**位置**：每轮 LLM 调用前临时构造并追加/插入的消息，不持久化到 messages 数组。代表：v0.9 Todo 注入（`injectTodoState`）。

**特点**：
- 动态生成：每轮调用前根据当前 state 重新构造
- 不持久化：只在本轮调用的 messages 里存在，不写入 session log，不影响下一轮的 messages 数组
- 最晚注入：在 prepareForInference（context 裁剪）之后、调用 provider 之前注入，保证不被裁掉
- 缓存不友好：因为每次都变，这部分必然 miss prompt cache——但因为只占少量 token（todo 列表通常几行），成本可控

**放什么**：
- 随对话进展变化的状态信息（当前 todo 列表、当前 plan 内容）
- 时效性提醒（"最近 N 轮没有用 todo，是否需要更新进度"）
- 临时上下文（context 裁剪通知）

**不放什么**：
- 稳定不变的规则（应该在 system prompt 或 tool description 里）
- 工具使用说明（应该在 tool description 里）
- 会长期存在的信息（考虑通过 session log 持久化而不是每次注入）

## 反模式

### ❌ 反模式 1：把所有提示词堆在 system prompt

```typescript
// 错误做法
systemPrompt += "Git操作规范：...\n"
systemPrompt += "文件编辑规范：...\n"
systemPrompt += "Todo使用规范：...\n"
systemPrompt += "Web搜索规范：...\n"
// 结果：system prompt 越来越长，模型注意力被稀释，token 浪费
```

问题：
- 模型做简单问答时，所有这些规则都在 token 计费
- 规则一多，互相冲突，模型不知道遵循哪条
- prompt caching 因为 system prompt 稳定所以能命中，但如果为了加规则频繁改 system prompt 反而破坏缓存
- 场景化规则在不相关的对话里是噪声

正确做法：各工具的规则放在各自的 description 里。

### ❌ 反模式 2：在 tool description 里重复 system prompt 已经说过的内容

```typescript
// 错误做法
bashTool.description = "Run shell commands. Remember: paths are relative to workspace root. ..."
```

"paths are relative to workspace root" 已经在 system prompt 里说了，每个工具都重复一遍只会浪费 token。

正确做法：tool description 只说这个工具特有的规则。

### ❌ 反模式 3：把动态信息写死在静态 prompt 里

比如试图在 system prompt 里写"当前 todo 列表：xxx"——todo 每次都变，system prompt 是会话启动时构建一次的，根本无法更新。

正确做法：每轮调用前动态注入（参考 `injectTodoState`）。

### ❌ 反模式 4：动态注入消息里塞静态规则

把"使用 bash 时要注意 xxx 规则"放在每轮注入的 todo system 消息里——这些规则不变，不应该每次重复发送浪费 token。

正确做法：静态规则放 tool description，动态状态才注入。

## 消息顺序与缓存影响

理解提示词放置位置，也要理解 prompt caching 的影响。AgentLoom 调用模型时 messages 的顺序是：

```
[0] System Prompt（稳定，构建一次）              ← 前缀缓存命中
[1] 历史 user/assistant/tool_result 消息      ← 追加不修改，大概率命中缓存
...
[N-1] 最新 user 消息（本轮用户输入）
[N] 动态注入的 system 消息（todo 等）         ← 每次变化，缓存 miss
```

**关键设计**：
- System Prompt 放在最前面，保证整个会话不变，最大化缓存命中率
- 历史消息只追加不修改，前缀（system + 早期历史）稳定命中缓存
- 动态注入的消息放在最后（追加到末尾），这样只有这一小段 miss，之前的大段历史仍然命中缓存

这也是为什么 v0.9 修复 bug 时把 todo 注入从"插在最后一条 user 消息之前"改为"追加到末尾"——除了避免打断 assistant→tool_result 配对外，也让缓存前缀最长。

## 现有实现对照

| 内容 | 载体 | 理由 |
|------|------|------|
| Agent 身份、全局规则 | System Prompt | 跨工具、稳定 |
| 工具概览（有哪些工具） | System Prompt | 帮助模型知道可用能力 |
| Todo 引导（复杂任务主动用） | System Prompt（一句话） + tool.description（详细规则） | 一句话提醒放全局，详细规则放在工具描述里 |
| update_todo 何时用/状态/正反例 | tool.description | 使用 update_todo 时才需要 |
| bash 命令风险分级说明 | tool.description | bash 专属规则 |
| edit_file 先读再改规则 | tool.description | edit_file 专属规则 |
| web_fetch 内容不可信提示 | tool.description | web 工具专属规则 |
| 当前 todo 列表 | 动态注入（追加末尾） | 随对话变化 |
| Context 裁剪通知 | 动态注入 | 偶尔出现，时效性强 |
| Git 操作流程（v0.10 新增） | bash 的 tool.description | bash 的子场景，动态拼接（gh 检测） |

## 新增功能时的判断清单

加一个新功能、新工具、新规则时，问自己：

1. **这条规则是全局通用的吗？**
   - 是 → 考虑是否放 system prompt（谨慎，避免 system prompt 膨胀）
   - 否 → 继续看

2. **这条规则是某个工具专属的吗？**
   - 是 → 放在该工具的 description 里
   - 否 → 继续看

3. **这条信息会随对话进展变化吗？**
   - 是 → 通过动态注入（参考 injectTodoState）
   - 否 → 再确认是不是应该放 tool description

4. **这条规则会根据环境条件启用/禁用吗？**（比如检测到 gh CLI 才说 PR 功能）
   - 是 → 运行时动态拼接到对应工具的 description 里
   - 否 → 静态写在 tool description 里

5. **如果放在 system prompt 里，模型做不相关任务时会看到这条规则吗？**
   - 会 → 不应该放 system prompt，下放给 tool description
   - 不会 → 可以考虑 system prompt

## 一句话总结

**全局规则在 system prompt，工具规则在 tool description，变化的状态动态注入。**
