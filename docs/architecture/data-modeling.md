# LoopForge 数据模型设计原则

本文档记录 LoopForge 在设计 agent harness 数据结构时应遵循的原则。

Agent harness 的复杂度并不只来自“功能多”，更来自多个系统之间需要长期协作：LLM、main loop、tools、permissions、workspace、session log、context、memory、UI、hooks、subagents 等。好的数据结构定义，是这些模块之间能够稳定协作的前提。

本文部分总结来自对成熟 agent harness 源码的学习，但目标不是复制成熟项目的复杂实现，而是提炼适合 LoopForge 渐进式实现的设计原则。

## 为什么数据结构是 harness 架构的核心

Agent harness 本质上是在协调一组连续发生的状态和事件：

```text
用户输入
LLM message
LLM streaming event
tool call
tool result
permission decision
workspace file
session log
context summary
memory
UI event
hook event
subagent event
```

如果这些对象都用 `string`、`any` 或具体 SDK 的原始对象传递，项目很快会出现几个问题：

- main loop 被 provider / SDK 细节污染。
- 工具系统和消息系统互相耦合。
- session log 无法稳定 replay。
- 后续新增 provider、tool、permission、memory 时需要大面积重构。
- 调试时很难知道“发生了什么”和“当前状态是什么”。

因此，LoopForge 应把关键概念建模成清晰、稳定、可序列化的数据结构，让模块之间只通过内部协议沟通。

## 好的数据结构有什么特点

### 1. 与具体 provider 解耦

好的 harness 数据结构不应该直接使用具体 SDK 类型，例如：

```ts
OpenAI.ChatCompletionMessageParam
Anthropic.MessageParam
```

而应该定义 LoopForge 自己的内部结构：

```ts
LlmMessage
LlmContentBlock
LlmStreamEvent
```

provider adapter 负责做格式转换。

这样 main loop、tool loop、session log 都不依赖具体模型 SDK。未来替换 provider 或增加新 provider 时，不需要重写 harness core。

### 2. 区分“状态”和“事件”

这是 agent harness 中非常关键的设计原则。

状态表示某个时刻留下来的数据：

```text
LlmMessage
ToolResult
WorkspaceFile
AgentRunState
```

事件表示运行过程中发生过什么：

```text
text_delta
message_done
tool_call
tool_result
permission_requested
session_start
session_end
```

例如：

```text
LlmMessage      是对话状态
LlmStreamEvent  是模型调用过程事件
SessionLogEvent 是会话日志事件
```

不要把它们混成一个类型。

### 3. 使用 discriminated union

推荐使用带 `type` 字段的联合类型表达不同变体：

```ts
type LlmContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; toolCallId: string; content: string };
```

优点：

- switch 逻辑清晰。
- TypeScript 可以做类型收窄。
- 后续扩展自然。
- 不需要到处判断某个可选字段是否存在。

不推荐：

```ts
type Block = {
  text?: string;
  toolName?: string;
  toolInput?: unknown;
  toolResult?: string;
};
```

这种结构会让语义变得模糊，也会让错误状态更难发现。

### 4. 保持内部协议稳定

成熟 harness 通常会有一组内部协议：

```text
LlmMessage
LlmStreamEvent
ToolDefinition
ToolCall
ToolResult
SessionLogEvent
PermissionDecision
```

它们不是随便的类型，而是模块之间的契约。

例如：

```text
provider adapter → main loop：LlmStreamEvent
main loop → provider adapter：LlmMessage[]
main loop → tool executor：ToolCall
tool executor → main loop：ToolResult
main loop → session log：SessionLogEvent
```

只要这些协议稳定，各模块就可以独立演进。

### 5. 不暴露 SDK 或实现细节

不推荐：

```ts
type ToolCall = OpenAI.ChatCompletionMessageToolCall;
```

推荐：

```ts
type LlmToolCallContent = {
  type: "tool_call";
  id: string;
  name: string;
  input: unknown;
};
```

具体 SDK 的格式差异，例如：

```text
OpenAI-compatible: function.arguments 通常是 JSON 字符串
Anthropic: tool input 可能直接是对象
```

都应该在 provider adapter 里转换掉，而不是泄漏到 main loop。

### 6. 职责分层清楚

不要让一个类型同时表示多个层次的概念。

例如，`LlmMessage` 不应该同时表示：

```text
LLM message
session_start
tool execution log
permission request
UI toast
```

应该拆成：

```text
LlmMessage
SessionLogEvent
ToolExecutionEvent
PermissionRequest
UiEvent
```

这会让边界更清晰，也便于测试和演进。

### 7. 可 JSON 序列化

harness 中很多数据最终需要写入 session log、用于 replay、resume、debug。

好的核心数据结构应尽量能自然序列化为 JSON。

推荐：

```ts
type SessionLogEvent =
  | { type: "session_start"; id: string; createdAt: string }
  | { type: "message"; message: LlmMessage }
  | { type: "tool_call"; toolCall: LlmToolCallContent }
  | { type: "tool_result"; toolResult: LlmToolResultContent };
```

不推荐把不能序列化的对象放入核心事件：

```ts
type Event = {
  run: () => Promise<void>;
  fileHandle: FileHandle;
  stream: AsyncIterable<unknown>;
};
```

这类对象适合存在运行时上下文中，不适合作为可持久化事件。

### 8. 当前够用，未来可扩展

不要过早定义几十种未来可能用到的类型。

但核心结构要能自然扩展。

例如 v0.1 只有文本，也可以先这样：

```ts
type LlmTextContent = {
  type: "text";
  text: string;
};

type LlmMessageContent = LlmTextContent[];
```

v0.2 加工具调用时再扩展为：

```ts
type LlmContentBlock =
  | LlmTextContent
  | LlmToolCallContent
  | LlmToolResultContent;
```

这就是“当前够用，未来可扩展”。

## Agent Harness 数据结构的 8 个层次

LoopForge 的数据结构可以按照以下 8 层理解。

## 第 1 层：Provider-neutral LLM 层

这一层描述 LoopForge 与模型交互的内部协议。

建议位置：

```text
src/llm/provider.ts
```

典型类型：

```text
LlmProvider
LlmMessage
LlmContentBlock
LlmStreamEvent
LlmChatRequest
LlmToolDefinition
```

职责：

```text
定义 main loop 与 provider adapter 的边界。
```

特点：

- 不依赖具体 SDK。
- 表达文本、工具调用、工具结果等模型相关内容。
- 表达 streaming event。
- provider adapter 负责和具体模型服务互相转换。

当前 v0.1 已经开始实现这一层。

## 第 2 层：Agent Runtime 层

这一层描述 agent loop 自己的运行状态。

建议位置：

```text
src/agent/types.ts
```

典型类型：

```text
AgentRunState
AgentTurn
AgentStep
AgentStopReason
RunAgentInput
RunAgentResult
```

示例：

```ts
type AgentRunState = {
  messages: LlmMessage[];
  turnCount: number;
  maxTurns: number;
};
```

职责：

```text
描述 main loop 如何运行、何时继续、何时停止。
```

特点：

- 不知道具体 provider。
- 不知道具体工具实现。
- 只协调抽象接口和内部数据结构。

## 第 3 层：Tool 层

这一层描述工具定义和工具执行结果。

建议位置：

```text
src/tools/types.ts
```

典型类型：

```text
ToolDefinition
ToolCall
ToolResult
ToolContext
ToolRegistryEntry
ToolExecutionError
```

示例：

```ts
type ToolDefinition<Input = unknown> = {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  isReadOnly: boolean;
  isConcurrencySafe: boolean;
  execute(input: Input, context: ToolContext): Promise<ToolResult>;
};
```

职责：

```text
描述 harness 能执行哪些外部动作。
```

特点：

- 工具不是普通函数。
- 工具有 schema。
- 工具有只读、并发、安全、权限等元信息。
- 工具结果应结构化。

## 第 4 层：Permission / Safety 层

这一层描述权限请求和权限决策。

建议位置：

```text
src/permissions/types.ts
```

典型类型：

```text
PermissionMode
PermissionRequest
PermissionDecision
PermissionRule
RiskLevel
```

示例：

```ts
type PermissionDecision =
  | { type: "allow" }
  | { type: "deny"; reason: string }
  | { type: "ask_user"; question: string };
```

职责：

```text
描述某个动作能不能执行。
```

特点：

- 模型只能提出动作。
- harness 决定是否执行。
- 用户确认是权限事件，不是 LLM message。

## 第 5 层：Workspace 层

这一层描述本地工作目录和文件访问边界。

建议位置：

```text
src/workspace/types.ts
```

典型类型：

```text
Workspace
WorkspacePath
ResolvedPath
FileReadResult
FileSnapshot
```

职责：

```text
描述工具能访问哪个目录、哪个文件，以及如何保证路径安全。
```

特点：

- 所有文件工具必须通过 workspace。
- path safety 在这一层实现。
- 不让工具随意读写系统文件。

## 第 6 层：Session / Persistence 层

这一层描述运行日志和持久化事件。

建议位置：

```text
src/persistence/types.ts
```

典型类型：

```text
SessionLogEvent
SessionMetadata
SessionSnapshot
ReplayEvent
```

示例：

```ts
type SessionLogEvent =
  | { type: "session_start"; id: string; createdAt: string }
  | { type: "message"; message: LlmMessage }
  | { type: "tool_call"; toolCall: LlmToolCallContent }
  | { type: "tool_result"; toolResult: LlmToolResultContent }
  | { type: "permission_decision"; decision: PermissionDecision }
  | { type: "session_end"; id: string; endedAt: string };
```

职责：

```text
记录运行过程中发生过什么。
```

特点：

- 可 JSON 序列化。
- 可 replay。
- 不等于 LLM 上下文。
- 是调试、恢复和审计的基础。

## 第 7 层：Context / Memory 层

这一层描述哪些信息进入 LLM 上下文。

建议位置：

```text
src/context/types.ts
```

典型类型：

```text
ContextWindow
ContextItem
ContextSummary
MemoryEntry
ContextTrimResult
```

职责：

```text
决定给 LLM 看什么。
```

特点：

- `messages` 不一定全部进入上下文。
- tool result 可能被截断。
- 旧消息可能被摘要。
- memory 是跨 session 的信息。

## 第 8 层：UI / CLI Event 层

这一层描述给用户看的运行事件。

建议位置：

```text
src/cli/events.ts
```

典型类型：

```text
UiEvent
ToolProgressEvent
RenderMessage
StatusLineState
```

职责：

```text
把内部事件转成用户可见输出。
```

特点：

- UI 不应该侵入工具逻辑。
- 工具只返回结构化结果。
- UI 层负责展示。

### UiEvent 与 SessionLogEvent 的区别

`SessionLogEvent` 面向持久化、replay、debug；`UiEvent` 面向实时展示和用户交互。

二者可以来自同一个底层动作，但不应该是同一个类型。

例如：

- 模型 streaming 的 `text_delta` 应转成 UI 展示事件，但通常不需要逐条写入 session log。
- 模型完成后的完整 `message_done` 应写入 session log，同时也可以转成 UI 的 message done 事件。
- 工具开始执行时，UI 可能需要 `tool_started` 事件，但 session log 更适合记录结构化 `tool_call`。
- 工具执行完成时，UI 可能需要 `tool_finished` 事件，而 session log 记录 `tool_result`。

因此，后续实现 TUI / CLI renderer 时，应单独定义 `UiEvent` / `CliEvent`，不要让 UI 直接复用 `SessionLogEvent`。

如果混用这两类事件，会导致 session log 被 spinner、status line、render tick 等 UI 噪音污染；也会让 UI 难以表达进度、临时状态和交互反馈。

### Entry Interaction Layer / InteractionPort

UI / CLI Event 层还需要继续和具体输入输出 IO 解耦。

CLI、TUI、Web、微信、飞书、IDE、SDK 都可以是 LoopForge 的入口交互层。它们负责接收用户输入、展示运行状态、请求用户确认，但不应该成为 harness runtime 本身。

因此，长期应引入 `InteractionPort` 这类抽象接口：

```ts
export type UserInputEvent =
  | { type: "user_message"; text: string }
  | { type: "user_interrupt" }
  | { type: "user_confirm"; id: string; approved: boolean };

export interface InteractionPort {
  read(): AsyncIterable<UserInputEvent>;
  emit(event: UiEvent): Promise<void>;
}
```

不同入口只需要实现这个接口：

```text
CliInteractionPort
TuiInteractionPort
WebSocketInteractionPort
FeishuInteractionPort
WechatInteractionPort
IdeInteractionPort
```

也就是说：

```text
Agent Runtime 产生 UiEvent
  ↓
InteractionPort 负责传输和展示
  ↓
CLI / TUI / Web / 飞书 / 微信 / IDE 等具体入口
```

这样可以保证 harness runtime 不直接依赖 `readline`、`process.stdout`、React / Ink、WebSocket 或任何具体平台 SDK。

v0.2 可以先使用 callbacks 作为轻量过渡；等到 TUI、Web 或多入口需求出现时，再正式抽象 `InteractionPort`。

## 8 层之间的关系

可以这样理解：

```text
Provider-neutral LLM 层
  ↕
Agent Runtime 层
  ↕
Tool 层
  ↕
Permission 层
  ↕
Workspace 层

Session / Persistence 层记录运行过程
Context / Memory 层决定发给 LLM 的上下文
UI / CLI Event 层负责展示
```

也可以画成：

```text
                ┌─────────────────────┐
                │      UI / CLI        │
                └──────────┬──────────┘
                           │
                ┌──────────▼──────────┐
                │   Agent Runtime      │
                │   Main Loop          │
                └──────┬───────┬──────┘
                       │       │
          ┌────────────▼───┐   │
          │ LLM Provider   │   │
          │ Abstraction    │   │
          └────────────────┘   │
                               │
                    ┌──────────▼──────────┐
                    │ Tool / Permission    │
                    │ Workspace            │
                    └──────────┬──────────┘
                               │
                    ┌──────────▼──────────┐
                    │ Session / Context    │
                    │ Memory / Persistence │
                    └─────────────────────┘
```

## 数据结构会逐步事件化

随着功能增长，LoopForge 会出现更多运行时事件：

```text
model_request_start
model_text_delta
model_message_done
tool_call
tool_result
permission_requested
permission_granted
context_trimmed
memory_written
session_resumed
subagent_started
subagent_done
```

事件化的好处：

- 好记录
- 好调试
- 好 replay
- 好接 UI
- 好接 hooks
- 好做 observability

因此，从 v0.1 开始使用 `LlmStreamEvent` 和 `SessionLogEvent` 是正确方向。

## 对 LoopForge 阶段实现的指导

每个阶段只实现当前需要的数据结构，但要放在正确层次。

### v0.1

```text
llm: LlmMessage / LlmStreamEvent / LlmProvider
persistence: SessionLogEvent
cli: REPL 消费 LlmStreamEvent
```

### v0.2

```text
llm: tool_call / tool_result content block
tools: ToolDefinition / ToolResult / ToolContext
workspace: Workspace root / path safety
agent: minimal loop
persistence: tool_call / tool_result event
```

### v0.5

```text
permissions: PermissionRequest / PermissionDecision
```

### v0.8

```text
context: ContextSummary / ContextTrimResult
```

### v0.13

```text
agent: SubagentRun / SubagentResult
```

## 最终原则

好的 agent harness 数据结构应具备这些特点：

```text
1. provider-neutral
2. 状态和事件分离
3. 使用 discriminated union
4. 内部协议稳定
5. 不暴露 SDK 细节
6. 职责分层清楚
7. 可 JSON 序列化
8. 可 replay / debug / resume
9. 当前够用，未来可扩展
```

如果 LoopForge 能把这些层分清楚，后续实现 tool loop、permission、context、memory、subagent 时就不会乱。

成熟 harness 的复杂度不是来自“代码写得多”，而是来自这些数据边界必须被清楚建模。LoopForge 应该用渐进式方式，把这些数据边界一层一层搭出来。
