# AgentLoom 工具集设计原则

本文档记录 AgentLoom 的工具集设计原则。

Agent harness 的工具不是越多越好。工具定义会进入模型上下文，工具数量、工具描述和输入 schema 都会占用 token，并影响模型判断“下一步该调用哪个工具”。因此，AgentLoom 的工具设计应遵循极简、正交、边界清晰的原则。

## 核心观点

AgentLoom 的工具集目标不是“工具数量最多”，而是：

```text
用尽量少、语义稳定、边界清晰的工具，覆盖核心编程任务。
```

过多工具会带来问题：

- 占用上下文空间。
- 增加模型选择负担。
- 提高工具误用概率。
- 增加权限判断复杂度。
- 增加 UI 展示和 session log 的复杂度。
- 让工具之间的职责边界变模糊。

因此，工具集应该“小而强”，而不是“大而碎”。

## 图灵完备不是唯一标准

只从能力上看，少量工具甚至一个 `bash` 工具就可以完成大量任务。比如有了 shell，模型可以执行：

```text
cat
find
rg
sed
python
npm test
git diff
```

从理论上说，这接近“图灵完备”。但 agent harness 的工具设计不能只看“能不能做到”，还要看：

- 是否安全。
- 是否可控。
- 是否方便权限管理。
- 是否方便审计和 replay。
- 是否方便 UI 展示。
- 是否能降低模型犯错概率。
- 是否能减少上下文污染。
- 是否便于后续并发调度。

例如，只提供 `bash(command)` 虽然能力很强，但也有明显问题：

- harness 很难判断命令是只读还是写入。
- 权限控制只能基于命令字符串，难度更高。
- 文件编辑无法天然提供 diff preview。
- 工具结果结构化程度低。
- UI 很难清楚展示模型到底做了什么。

所以，工具集设计不能只追求图灵完备，还要追求安全、可解释和高成功率。

## 工具应保持正交

工具之间应该尽量没有重复语义。

不推荐同时提供多个功能相似的工具：

```text
read_file
view_file
cat_file
open_file
```

这会让模型困惑：它不知道该选哪个，也可能在工具之间反复尝试。

更好的方式是提供一个稳定工具：

```text
read_file
```

工具应该满足：

- 名称清晰。
- 描述简短准确。
- 输入 schema 明确。
- 职责单一。
- 与其他工具低重叠。

## 专用工具与 bash 的边界

AgentLoom 应采用以下原则：

```text
高频、安全边界清晰、需要结构化控制的能力 → 专用工具
低频、开放式、临时性能力 → bash 兜底
```

### 适合做成专用工具的能力

这些能力值得做成专用工具：

```text
read_file
edit_file
write_file
grep
glob
ask_user
todo_update
```

原因：

- 高频使用。
- 参数结构明确。
- 权限边界清楚。
- UI 可以专门渲染。
- session log 更容易审计。
- 后续可以做并发 / staleness check / diff preview。

### 适合交给 bash 的能力

这些能力可以先交给 bash：

```text
npm test
npm run typecheck
git status
git diff
一次性脚本
临时诊断命令
```

不要一开始把每个 shell 命令都包装成独立工具，否则工具集会快速膨胀。

## 工具应与权限边界对齐

如果某类操作需要独立权限控制，它就更适合成为专用工具。

例如：

```text
read_file  → 通常可直接允许
edit_file  → 需要 diff preview 和用户确认
write_file → 需要用户确认
bash       → 需要命令风险分类
ask_user   → 需要阻塞等待用户输入
```

专用工具让 harness 能清楚知道模型想做什么，从而更准确地应用权限策略。

如果所有能力都走 bash，harness 必须解析任意 shell 字符串，安全边界会更模糊。

## 工具 schema 要短而清楚

每个工具都会占用上下文。因此工具描述应避免过长。

一个好的工具说明应该回答：

```text
这个工具做什么？
什么时候该用？
输入参数是什么？
有什么不能做？
```

但不要把大量实现细节写进工具描述。复杂规则应由 harness 执行，而不是都塞给模型记忆。

## 工具定义不只是执行函数

成熟 harness 中的工具定义通常不只是：

```text
name + schema + run
```

工具是 harness 操作外部世界的边界，因此工具定义应逐步携带更多语义信息：

```text
是否只读
是否可并发
是否有破坏性
是否需要权限
是否可中断
结果最大可进入上下文的大小
工具结果如何转成模型可见内容
工具结果如何转成 UI 展示内容
```

AgentLoom 不需要在早期一次性实现所有字段，但应保持工具抽象可以自然扩展。

当前 v0.2 的最小工具定义包含：

```text
name
description
inputSchema
isReadOnly
isConcurrencySafe
run
```

后续可以逐步增加：

```text
validateInput
isDestructive
permission / riskLevel
interruptBehavior
maxResultSizeChars
resultStoragePolicy
```

这样可以避免把工具执行、安全判断、结果处理和 UI 展示全部塞进 main loop。

## ToolExecutor 是工具执行管线

main loop 不应该直接调用具体工具的 `run` 函数。

更好的边界是：

```text
main loop
  ↓
ToolExecutor.execute(toolCall, context)
  ↓
ToolRegistry 查找 ToolDefinition
  ↓
输入校验 / 权限 / hook / 错误捕获
  ↓
ToolDefinition.run(input, context)
  ↓
ToolResult
  ↓
LlmToolResultContent
```

`ToolDefinition.run` 只负责具体工具逻辑，例如 `read_file` 如何读取文件。

`ToolExecutor.execute` 是 harness 层统一入口，负责：

- 查找工具。
- 校验输入。
- 捕获异常。
- 包装错误结果。
- 把内部 `ToolResult` 转成可回灌给模型的 `LlmToolResultContent`。
- 后续接入权限、hook、telemetry、结果截断等横切逻辑。

这个分层可以保持 main loop 极简，也让工具系统更容易测试。

## 工具结果应分层表达

一次工具执行的结果，可能需要面向多个消费者：

```text
模型：需要简洁、结构化、低 token 的 tool_result
UI：需要可读、可高亮、可折叠的展示事件
session log：需要可持久化、可 replay、可审计的 trace
telemetry：需要耗时、成功率、错误类型等统计信息
```

因此不要把所有结果都塞进一个字符串，也不要让 UI 直接复用 session log 事件。

建议保持这些层次：

```text
ToolResult            // 工具内部结果
LlmToolResultContent  // 回灌给模型的结果内容块
SessionLogEvent       // 持久化运行轨迹
UiEvent / CliEvent    // 后续 UI 展示事件
```

后续工具结果变大时，可以引入：

```text
maxResultSizeChars
结果预览
完整结果落盘
message 中只放摘要和文件引用
```

这可以避免大工具结果污染 LLM 上下文。

## 工具多了以后再考虑延迟加载

成熟 harness 可能会引入工具搜索、延迟加载或按需加载工具 schema。

目标是避免所有工具定义一次性进入上下文：

```text
工具少：直接把工具 schema 暴露给模型
工具多：先暴露工具搜索 / 工具索引，再按需加载具体工具
```

AgentLoom 当前不需要实现工具搜索。早期应优先保持工具集极简。只有当工具数量明显增长、工具 schema 开始占用大量上下文时，再考虑：

```text
deferred tools
tool search
tool categories
tool presets
```

## 不要盲目复制成熟 harness 的复杂度

从成熟 harness 可以学习到工具设计的方向，但不要在早期直接复制复杂实现。

当前不建议直接照搬：

- 复杂 bash 安全系统。
- streaming tool executor。
- 大规模 MCP 工具池。
- 工具搜索系统。
- 工具和 React / Ink UI 深度耦合的实现方式。
- 大量环境变量驱动的 feature gate。

AgentLoom 更适合先实现清晰、可读、可测试的最小工具链路，再按阶段增强。

## 阶段性演进建议

AgentLoom 的工具集应随着阶段渐进增加，而不是一次性铺满。

### v0.2

只实现：

```text
read_file
```

目标是跑通最小 tool loop。

### v0.3

增加只读代码理解工具：

```text
list_files
glob
grep
```

这些是高频只读能力，适合专用工具，并且后续可以并发执行。

### v0.4

增加文件修改工具：

```text
edit_file
write_file
```

这些涉及副作用，适合专用工具，以便实现 diff preview、staleness check 和权限确认。

### v0.6

增加受权限控制的兜底工具：

```text
bash
```

bash 不应默认无约束执行。它需要命令分类、权限确认、timeout 和输出截断。

### 长期核心工具集

AgentLoom 长期核心工具集可以保持在较小规模：

```text
read_file
list_files / glob
grep
edit_file
write_file
bash
ask_user
todo_update
```

这个规模已经足以覆盖大多数本地 coding agent 任务。

## 不建议的方向

不建议一开始提供大量细碎工具，例如：

```text
cat_file
ls
mkdir
touch
npm_test
git_status
git_diff
git_log
install_package
run_linter
run_formatter
```

这些工具并非永远不能有，但在早期阶段会增加上下文负担和工具选择复杂度。

如果某个能力只是 bash 的一个简单命令，而且不需要特殊权限边界、结构化结果或专门 UI，就不必立刻成为独立工具。

## 判断一个工具是否值得加入

新增工具前，应该问：

1. 这个能力是否高频？
2. 它是否有清晰、稳定的输入 schema？
3. 它是否能减少模型犯错？
4. 它是否能提供更好的安全边界？
5. 它是否能让权限控制更清楚？
6. 它是否能让 UI / session log 更容易理解？
7. 它是否和现有工具语义重叠？
8. 如果用 bash 兜底，是否已经足够？

只有当工具能明显改善安全性、可控性、成功率或用户体验时，才值得加入。

## 与成熟 harness 的关系

成熟 agent harness 往往会有很多工具和扩展机制，但那是长期演进的结果。

AgentLoom 是学习型、渐进式开源项目，应吸收成熟 harness 的设计思想，而不是复制其复杂度。

因此，AgentLoom 的工具集设计原则是：

```text
少量核心工具
清晰职责边界
结构化输入输出
权限可控
UI 可解释
后续可扩展
```

## 最终原则

AgentLoom 的工具集应遵循：

```text
小而正交
少而稳定
高频专用
低频兜底
安全优先
阶段演进
```

工具集极简不是为了省代码，而是为了让模型更容易正确选择工具，让 harness 更容易控制外部世界，也让用户更容易理解 agent 正在做什么。
