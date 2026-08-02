# 入口交互层设计原则

本文档记录 AgentLoom 关于入口交互层的长期设计原则。

入口交互层指用户或外部系统进入 AgentLoom 的方式。当前最早的入口是本地 CLI，但未来可能扩展到 TUI、Web 页面、SDK、IDE、微信、飞书、远程 runner 等。无论入口如何变化，AgentLoom 的 harness runtime 都应保持稳定，不应直接依赖具体输入输出 IO。

## 为什么需要入口交互层

Agent harness 的核心是 runtime，而不是某一种 UI。

如果 harness runtime 直接依赖：

```text
readline
process.stdin
process.stdout
React / Ink
WebSocket
飞书 SDK
微信 SDK
VSCode API
```

那么后续新增入口时，就必须改 main loop、tool executor 或 permission 逻辑。这会导致 harness core 被具体平台污染。

正确方向是：

```text
入口交互层可以变化
harness runtime 保持稳定
二者通过抽象事件和接口通信
```

## 分层模型

建议长期采用以下分层：

```text
Entry Interaction Layer
  CLI / TUI / Web / SDK / IDE / 飞书 / 微信
        ↓
InteractionPort
        ↓
Harness Runtime
        ↓
LLM / Tools / Workspace / Session / Permission
```

各层职责：

- **Entry Interaction Layer**：负责具体平台输入输出，例如命令行、网页、IDE、聊天机器人。
- **InteractionPort**：把入口平台提供的交互能力抽象为统一输入输出接口，例如 CLI 的 stdin/stdout、Web 的 WebSocket、飞书 / 微信的消息 API、IDE 的面板和编辑器事件。它不表示 harness runtime 的内部能力。
- **Harness Runtime**：执行 agent loop、工具调用、权限检查、上下文维护。
- **LLM / Tools / Workspace / Session / Permission**：runtime 依赖的内部能力组件。

## 入口交互层是什么

入口交互层可以有多种实现：

```text
CliInteractionPort
TuiInteractionPort
WebSocketInteractionPort
SdkInteractionPort
IdeInteractionPort
FeishuInteractionPort
WechatInteractionPort
```

这些入口负责：

- 接收用户输入
- 展示 assistant 输出
- 展示工具调用过程
- 展示工具结果
- 请求用户确认
- 处理中断
- 渲染状态栏、diff、todo 等界面信息

但它们不应该负责：

- 解析具体模型服务的 stream chunk
- 直接执行工具
- 直接读写 workspace 文件
- 管理 provider-specific 配置
- 决定 agent loop 何时继续或停止

## Harness Runtime 不应该依赖具体 IO

`runAgent` 或未来的 main loop 中不应该直接出现：

```ts
console.log(...)
process.stdout.write(...)
readline.question(...)
```

这些都属于具体入口实现。

更好的方式是让 runtime 产生事件，入口层负责渲染：

```ts
await interaction.emit({ type: "assistant_text_delta", text });
```

或者在早期阶段使用 callbacks：

```ts
callbacks: {
  onTextDelta(text) {},
  onToolCall(toolCall) {},
  onToolResult(toolResult) {},
}
```

callbacks 是 `InteractionPort` 的轻量过渡形态。

## UiEvent / SessionLogEvent / LlmStreamEvent 的区别

入口交互层设计必须区分不同事件层级。

### LlmStreamEvent

`LlmStreamEvent` 是 provider adapter 发给 agent runtime 的模型调用过程事件。

例如：

```text
text_delta
message_done
tool_call_done
error
```

它描述的是模型服务调用过程中发生了什么。

### SessionLogEvent

`SessionLogEvent` 是持久化事件，用于 replay、debug、resume。

例如：

```text
session_start
message
tool_call
tool_result
session_end
```

它描述的是本次 session 中发生过什么。

### UiEvent

`UiEvent` 是展示事件，用于入口层实时渲染。

例如：

```text
assistant_text_delta
tool_call_started
tool_call_finished
status_changed
error_message
permission_requested
```

它描述的是用户现在应该看到什么。

### 为什么不能混用

同一个底层动作可能会产生不同层的事件：

```text
模型输出 text_delta
  → UiEvent: assistant_text_delta
  → 通常不写入 SessionLogEvent

模型完成 assistant message
  → SessionLogEvent: message
  → UiEvent: assistant_message_done

工具开始执行
  → UiEvent: tool_call_started
  → SessionLogEvent: tool_call

工具执行完成
  → UiEvent: tool_call_finished
  → SessionLogEvent: tool_result
```

如果把 `SessionLogEvent` 直接当作 UI 事件，会导致 session log 被 spinner、status line、render tick 等 UI 噪音污染。

如果把 `UiEvent` 直接当作持久化事件，会导致 replay 无法稳定表达真实 agent execution。

## InteractionPort 设计草案

长期可以定义：

```ts
export type UserInputEvent =
  | { type: "user_message"; text: string }
  | { type: "user_interrupt" }
  | { type: "user_confirm"; id: string; approved: boolean };

export type UiEvent =
  | { type: "assistant_text_delta"; text: string }
  | { type: "assistant_message_done"; message: LlmMessage }
  | { type: "tool_call_started"; toolCall: LlmToolCallContent }
  | { type: "tool_call_finished"; result: LlmToolResultContent }
  | { type: "status"; message: string }
  | { type: "error"; message: string };

export interface InteractionPort {
  read(): AsyncIterable<UserInputEvent>;
  emit(event: UiEvent): Promise<void>;
}
```

如果后续需要用户确认，可以扩展：

```ts
export interface InteractionPort {
  read(): AsyncIterable<UserInputEvent>;
  emit(event: UiEvent): Promise<void>;
  ask?(question: AskUserQuestion): Promise<UserAnswer>;
}
```

调用方向：

- `read()`：入口层实现，harness runtime 调用并消费。数据方向是入口层 → harness runtime。例如 CLI 从 `readline` 读取用户输入，Web 从 WebSocket 收到用户消息，然后统一产出 `UserInputEvent`。
- `emit(event)`：harness runtime 调用，入口层实现并展示。数据方向是 harness runtime → 入口层。例如 runtime 产生 `assistant_text_delta`，CLI 写入 stdout，Web 推送到浏览器，飞书 / 微信发送消息。
- `ask(question)`：harness runtime 调用，入口层展示问题并等待用户回答。数据方向是 harness runtime → 入口层 → 用户 → harness runtime。它适合权限确认、方案选择、危险操作确认等场景。

其中：

- CLI 可以把 `emit` 实现为 `console.log` / `process.stdout.write`。
- TUI 可以把 `emit` 实现为 React / Ink 状态更新。
- Web 可以把 `emit` 实现为 WebSocket 推送。
- 飞书 / 微信可以把 `emit` 实现为消息发送或卡片更新。

一句话理解：

```text
read()  : 入口层写用户输入，harness runtime 读
emit()  : harness runtime 写 UI 事件，入口层读并展示
ask()   : harness runtime 发起问题，入口层展示并把用户答案返回
```

## v0.2 的过渡方案：callbacks

v0.2 不需要正式实现 `InteractionPort`。

当前可以继续使用 callbacks 作为轻量过渡：

```ts
callbacks: {
  onTextDelta(text) {},
  onToolCall(toolCall) {},
  onToolResult(toolResult) {},
}
```

这已经体现了入口交互层解耦思想：

```text
runAgent 不直接写 stdout
runAgent 通过 callbacks 把运行时信息交给 CLI
CLI 决定如何展示这些信息
```

后续当 UI 复杂度增加时，再把 callbacks 演进为正式的 `UiEvent` / `InteractionPort`。

## 后续演进路线

### v0.2

- 使用 callbacks 作为轻量入口交互抽象。
- CLI 负责展示 text delta、tool call、tool result。
- 不正式定义完整 `UiEvent`。

### v0.5 / v0.6

- 权限确认和 bash 执行出现后，开始设计更明确的交互事件。
- 权限确认不应写死为 CLI prompt，应预留抽象边界。

### v0.14

- 正式定义 `UiEvent` / `CliEvent`。
- 正式定义 `InteractionPort`。
- 将 CLI / TUI renderer 与 harness runtime 解耦。

### v1.x

- 支持 Web / SDK / IDE / 远程入口。
- 入口层只实现 `InteractionPort`，不重复实现 agent loop。

## 从成熟 harness 学到的设计点

从 `temp/claude` 的学习中，可以总结出几个值得 AgentLoom 借鉴的方向：

1. **入口分发要薄**：入口层负责选择运行模式，不承载核心 runtime。
2. **runtime 输出事件，而不是直接操作 UI**：核心运行时应该通过事件或 generator 向外发出状态。
3. **headless / SDK 模式适合结构化 IO**：未来可以支持 NDJSON 输出，方便自动化和远程调用。
4. **权限确认要抽象**：交互式确认、自动确认、远程确认都应该是同一权限接口的不同实现。
5. **UI 事件和持久化事件要分开**：实时展示和 replay/debug 是不同目标。
6. **不要让工具逻辑和 UI 绑定**：工具返回结构化结果，入口层负责展示。

## 不要过早实现的内容

AgentLoom 当前不应过早实现：

- 微信 / 飞书入口
- WebSocket 入口
- SDK control protocol
- 完整远程运行协议
- 复杂 TUI renderer
- 机器可读 NDJSON 协议

这些都应该建立在稳定的 agent loop、tool system、permission、session log 之后。

## 最终原则

入口交互层设计的核心原则是：

```text
CLI 是入口，不是 harness。
Web 是入口，不是 harness。
IDE 是入口，不是 harness。
飞书 / 微信也是入口，不是 harness。

Harness runtime 只依赖抽象输入输出接口。
具体入口负责把用户输入转换为内部事件，并把 runtime 事件展示给用户。
```

这样 AgentLoom 才能从一个本地 CLI 工具，逐步演进成支持多入口的 agent harness。