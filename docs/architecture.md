# LoopForge 架构文档

## 目录

- [整体架构](#整体架构)
- [目录结构](#目录结构)
- [分层设计](#分层设计)
- [核心模块详解](#核心模块详解)
- [数据流向](#数据流向)
- [关键设计原则](#关键设计原则)

---

## 整体架构

LoopForge 是一个从零实现的本地编程 Agent Harness。采用经典的四层分层架构：

```
┌─────────────────────────────────────────────────────────────┐
│                        CLI 层                                │
│  ┌─────────┐  ┌────────┐  ┌────────┐  ┌────────┐            │
│  │  main   │  │  repl  │  │ session│  │  list  │            │
│  │ (入口)   │  │ (交互) │  │ 子命令  │  │ (展示) │            │
│  └─────────┘  └────────┘  └────────┘  └────────┘            │
├─────────────────────────────────────────────────────────────┤
│                      Agent 核心层                            │
│  ┌────────────┐  ┌───────────────────────────────────┐     │
│  │ run-agent  │  │        Session Manager            │     │
│  │ (主循环)    │  │  ┌─────────────────────────────┐ │     │
│  │            │  │  │      RunningSession         │ │     │
│  │            │  │  │  - turnCount / usage 统计   │ │     │
│  │            │  │  │  - 统一持久化入口           │ │     │
│  │            │  │  └─────────────────────────────┘ │     │
│  └────────────┘  └───────────────────────────────────┘     │
├─────────────────────────────────────────────────────────────┤
│                    基础设施层                                │
│  ┌─────────┐  ┌─────────┐  ┌─────────┐  ┌─────────┐        │
│  │  LLM    │  │  Tools  │  │ Perms   │  │  Shell  │        │
│  │ Provider│  │  Exec   │  │  Gate   │  │ Provider│        │
│  └─────────┘  └─────────┘  └─────────┘  └─────────┘        │
│  ┌─────────┐  ┌─────────┐  ┌─────────┐                     │
│  │  Web    │  │Workspace│  │ Config  │                     │
│  │ Search  │  │  Path   │  │   Env   │                     │
│  └─────────┘  └─────────┘  └─────────┘                     │
├─────────────────────────────────────────────────────────────┤
│                    Persistence 层                           │
│  ┌────────────────┐  ┌──────────────┐  ┌──────────────┐    │
│  │  session-log   │  │ session-meta │  │session-reader│    │
│  │  (JSONL 事件)  │  │  (统计数据)  │  │ (上下文重建)  │    │
│  └────────────────┘  └──────────────┘  └──────────────┘    │
└─────────────────────────────────────────────────────────────┘
```

---

## 目录结构

```
src/
├── agent/                    # Agent 核心层
│   ├── bootstrap.ts          # 全局依赖组装（组合根）
│   ├── run-agent.ts          # Manual Agent Loop 主循环
│   └── session/
│       ├── manager.ts        # 会话工厂 & 查询服务
│       └── running-session.ts # 运行时会话上下文（统一持久化入口）
│
├── cli/                      # CLI 交互层
│   ├── main.ts               # 命令行入口 & 路由分发
│   ├── repl.ts               # 交互式 REPL 循环
│   └── session/              # session 子命令
│       ├── commands.ts       # 命令类型定义
│       ├── parser.ts         # 命令行参数解析
│       ├── list.ts           # 会话列表展示
│       ├── new.ts            # 新建会话流程
│       ├── resume.ts         # 恢复会话流程
│       └── replay.ts         # 会话只读回放
│
├── config/
│   └── env.ts                # 环境变量配置读取
│
├── llm/                      # LLM Provider 抽象
│   ├── provider.ts           # LlmProvider 接口定义
│   ├── factory.ts            # Provider 工厂
│   └── openai-compatible.ts  # OpenAI 兼容协议适配器
│
├── permissions/              # 权限系统
│   ├── types.ts              # 权限类型定义
│   ├── config.ts             # 权限配置读取
│   ├── default-policy.ts     # 默认权限策略
│   └── gate.ts               # PermissionGate 决策入口
│
├── persistence/              # 持久化层（纯数据读写）
│   ├── session-log.ts        # JSONL 事件日志写入
│   ├── session-metadata.ts   # 会话元数据读写
│   └── session-reader.ts     # JSONL 解析 & 上下文重建
│
├── shell/                    # Shell 执行抽象
│   ├── shell-provider.ts     # ShellProvider 接口
│   ├── shell-provider-factory.ts # 工厂
│   ├── bash-shell-provider.ts # Bash 实现
│   └── shell-path.ts         # Shell 路径探测
│
├── tools/                    # 工具层
│   ├── types.ts              # 工具类型定义
│   ├── registry.ts           # 工具注册表
│   ├── executor.ts           # 工具执行器
│   ├── read-tracker.ts       # 文件读取追踪器
│   ├── limits.ts             # 工具输出截断
│   ├── secret-redaction.ts   # 敏感信息脱敏
│   ├── diff.ts               # 编辑 Diff 生成
│   ├── bash-risk.ts          # Bash 风险分类
│   │
│   ├── read-file.ts          # 读取文件
│   ├── list-files.ts         # 列出目录
│   ├── glob.ts               # 文件名匹配
│   ├── grep.ts               # 内容搜索
│   ├── edit-file.ts          # 编辑文件
│   ├── write-file.ts         # 写入文件
│   ├── bash.ts               # Shell 命令执行
│   ├── web-search.ts         # 网络搜索
│   └── web-fetch.ts          # 网页抓取
│
├── utils/
│   ├── errors.ts             # 基础错误类型
│   └── product.ts            # 产品元信息
│
├── web/                      # Web 搜索 Provider 抽象
│   ├── search-provider.ts    # SearchProvider 接口
│   ├── search-provider-factory.ts # 工厂
│   └── tavily-search-provider.ts # Tavily 实现
│
└── workspace/                # 工作区管理
    ├── types.ts              # 工作区类型
    ├── path-safety.ts        # 路径安全检查
    ├── ignore.ts             # .gitignore 解析
    └── workspace.ts          # 工作区根目录管理
```

---

## 分层设计

### 严格的依赖方向

```
CLI 层 → Agent 层 → 基础设施层 → Persistence 层
```

**反向依赖是禁止的**：
- ❌ Persistence 层不能调用 Agent 层
- ❌ Agent 层不能调用 CLI 层
- ❌ 基础设施层不能依赖上层

### 各层职责边界

| 层级 | 职责 | 不应包含 |
|------|------|----------|
| **CLI 层** | 用户交互、终端展示、命令路由、权限询问 | 业务逻辑、持久化写入、状态管理 |
| **Agent 层** | 主循环调度、会话管理、业务状态、统一持久化 | 终端渲染、具体工具实现、直接文件 I/O |
| **基础设施层** | 工具实现、Provider 适配、权限策略、路径安全 | 业务流程控制、UI 逻辑 |
| **Persistence 层** | 纯数据读写、文件格式解析 | 业务逻辑、状态计算 |

---

## 核心模块详解

### 1. CLI 层

#### `cli/main.ts` - 入口分发

**职责**：
- 解析命令行参数
- 路由到对应的子命令处理器
- 初始化全局依赖（调用 bootstrap）

**设计原则**：
- 只做分发，不执行业务逻辑
- 所有具体实现委托给专门的命令处理器

#### `cli/repl.ts` - 交互式 REPL

**核心能力**：
- 维护内存中的 `messages` 上下文
- 读取用户输入，处理 `/exit` `/clear` 命令
- 调用 `runAgent` 执行一次完整的 agent run
- 展示 streaming 输出、工具调用、工具结果

**关键架构决策**：

```typescript
// ✅ 正确：持久化委托给 RunningSession
await options.runningSession.recordMessage(userMessage);

// ❌ 错误：CLI 层不应该直接写持久化
// await sessionLog.write({ type: "message", message: userMessage });
```

**回调职责分离**：
```typescript
callbacks: {
  // 只做终端展示，不做任何业务逻辑或持久化
  onTextDelta(text) { process.stdout.write(text); },
  onToolCall(toolCall) { process.stdout.write(`[tool_call] ...\n`); },
  onToolResult(toolResult) { process.stdout.write(`[tool_result] ...\n`); },
}
```

#### `cli/session/*.ts` - 子命令处理器

每个子命令一个文件，单一职责：

| 文件 | 职责 |
|------|------|
| `list.ts` | 调用 `getAllSessions()` 获取数据，格式化为表格输出 |
| `new.ts` | 询问"是否继续上次会话"，分发到 resume 或 create |
| `resume.ts` | 调用 `prepareResumeSession()`，启动 REPL |
| `replay.ts` | 只读回放会话历史，不启动 agent |

---

### 2. Agent 核心层

#### `agent/bootstrap.ts` - 组合根 (Composition Root)

**设计模式**：依赖注入的组合根

**职责**：
- 读取环境配置
- 创建 Provider 实例
- 创建 Workspace 实例
- 注册所有工具到 ToolRegistry
- 创建 PermissionGate 和 ToolExecutor
- 返回组装好的 `AppDependencies`

**关键原则**：
- 所有依赖在这里一次性创建完成
- 上层不需要知道依赖是怎么创建的
- 便于测试时替换 mock 依赖

#### `agent/run-agent.ts` - Manual Agent Loop

**这是 Harness 的核心心脏**

**主循环流程**：

```
用户消息 → 模型请求 → 流式事件消费
     ↑                    ↓
     │              工具调用？
     │                /   \
     │             是      否
     │            /         \
     │     执行工具        自然结束
     │          ↓
     └── 回灌工具结果
```

**关键代码位置**：

```typescript
// 统一持久化入口 - 所有持久化都通过 RunningSession
await input.runningSession?.recordMessage(turn.assistantMessage);
await input.runningSession?.recordToolCall(event.toolCall);
await input.runningSession?.recordToolResult(result);
await input.runningSession?.recordUsage(event.usage);
```

**事件处理流程**：
1. `text_delta` → 发给 UI callback
2. `tool_call_done` → 收集 + 持久化 + UI 通知
3. `message_done` → 保存完整消息
4. `usage` → 持久化用量统计
5. `error` → 中止并返回错误

#### `agent/session/manager.ts` - 会话工厂

**设计模式**：Factory + Application Service

**核心方法**：

| 方法 | 职责 |
|------|------|
| `prepareNewSession()` | 创建新会话的所有对象 |
| `prepareResumeSession()` | 恢复历史会话的所有对象 |
| `getAllSessions()` | 查询所有会话元数据 |
| `getLastSession()` | 获取最近活跃的会话 |

**关键职责**：
- 是所有 `RunningSession` 的唯一创建入口
- CLI 层永远不直接 `new RunningSession()`
- 确保创建时的一致性（sessionLog + metadata + runningSession）

#### `agent/session/running-session.ts` - 统一持久化入口

**这是 v0.7 架构的核心创新**

```typescript
export class RunningSession {
  constructor(
    public readonly sessionId: string,
    public readonly sessionLog: SessionLog,
    private turnCount: number,
    private totalUsage: LlmUsage,
  )

  // 所有持久化操作的统一入口
  async recordTurn(): Promise<void>
  async recordUsage(usage: LlmUsage): Promise<void>
  async recordMessage(message: LlmMessage): Promise<void>
  async recordToolCall(toolCall: LlmToolCallContent): Promise<void>
  async recordToolResult(toolResult: LlmToolResultContent): Promise<void>
}
```

**设计价值**：

1. **内聚**：所有会话状态和持久化操作集中在一个地方
2. **一致**：调用方不需要知道"写 JSONL 还是写 metadata"
3. **可测**：可以 mock RunningSession 测试上层逻辑
4. **可扩展**：未来加数据库持久化只改这一个地方

---

### 3. Persistence 层

#### 双存储模型

```
┌─────────────────────────────────────────────────────┐
│                    会话存储                          │
│                                                     │
│  ┌───────────────────────────────────────────────┐ │
│  │  session-<id>.jsonl                           │ │
│  │  事件溯源日志                                  │ │
│  │  - session_start                              │ │
│  │  - message                                    │ │
│  │  - tool_call                                  │ │
│  │  - tool_result                                │ │
│  │                                               │ │
│  │  用途：上下文重建、回放、审计                  │ │
│  └───────────────────────────────────────────────┘ │
│                                                     │
│  ┌───────────────────────────────────────────────┐ │
│  │  session-<id>.meta.json                       │ │
│  │  状态快照                                     │ │
│  │  - name: 会话名称                             │ │
│  │  - provider: 模型提供者                       │ │
│  │  - model: 模型名                              │ │
│  │  - turnCount: 对话轮数                        │ │
│  │  - usage: token 用量统计                      │ │
│  │  - createdAt: 创建时间                        │ │
│  │  - lastActiveAt: 最后活跃时间                 │ │
│  │                                               │ │
│  │  用途：列表展示、快速查询、成本统计            │ │
│  └───────────────────────────────────────────────┘ │
└─────────────────────────────────────────────────────┘
```

#### `persistence/session-log.ts` - 事件日志

**SessionLogEvent 类型**：

```typescript
type SessionLogEvent =
  | { type: "session_start"; id: string; createdAt: string }
  | { type: "message"; message: LlmMessage }
  | { type: "tool_call"; toolCall: LlmToolCallContent }
  | { type: "tool_result"; toolResult: LlmToolResultContent };
```

**关键设计决策 - 移除 session_end 事件**：
- 大部分场景（崩溃/Ctrl+C）无法可靠写入结束事件
- 保持不对称不如一致不写
- metadata 的 `lastActiveAt` 已能标记最后活跃时间

#### `persistence/session-reader.ts` - 读取与重建

**核心能力**：
- `readSessionEvents()`: 解析 JSONL，跳过损坏行
- `rebuildMessages()`: 从事件中提取 message 重建 LLM 上下文

**容错设计**：
- 单条 JSON 损坏不影响整个会话
- 只提取 `type: "message"` 的事件
- 其他事件类型用于扩展功能（回放分析等）

---

### 4. 基础设施层

#### LLM Provider 抽象

**接口隔离原则**：

```typescript
// provider.ts - 定义纯接口，不依赖任何 SDK
interface LlmProvider {
  streamChat(options: ChatOptions): AsyncIterable<LlmStreamEvent>
}

// openai-compatible.ts - 具体适配器，只在这个文件依赖 SDK
class OpenAiCompatibleProvider implements LlmProvider {
  // 把 OpenAI SDK 的 stream chunk 转成内部 LlmStreamEvent
}
```

**价值**：换模型提供者只需要加一个 adapter 文件，main loop 完全不用改

#### 工具执行流水线

```
模型 tool_call
    ↓
ToolExecutor.execute()
    ↓
PermissionGate.checkPreparedAction()
    ├─ allow → 直接执行
    ├─ deny → 返回拒绝结果
    └─ confirm → CLI 询问用户
    ↓
Tool.run() 执行具体逻辑
    ↓
secret redaction → output truncation → error handling
    ↓
返回 tool_result
```

**关键文件**：
- `tools/executor.ts` - 执行调度 + 权限检查
- `tools/bash-risk.ts` - Bash 命令风险分类
- `tools/secret-redaction.ts` - 输出脱敏
- `tools/limits.ts` - 输出截断

#### 权限系统

**风险等级分层处理**：

| 风险等级 | 默认行为 | bypassPermissions |
|----------|----------|-------------------|
| `read_only` | allow | allow |
| `test_or_build` | allow | allow |
| `workspace_write` | confirm | allow |
| `network_or_external` | confirm | confirm |
| `dangerous` | deny | deny |

**关键原则**：
- dangerous 级别的命令永远拒绝，bypass 也不放行
- network 级别的命令即使 bypass 也需要确认
- 权限策略集中在 `permissions/default-policy.ts`

---

## 数据流向

### 新建会话流程

```
用户: npm run dev
    ↓
cli/main.ts → parse args → runNewSessionFlow()
    ↓
cli/session/new.ts → getLastSession() → 询问是否继续?
    ↓ 选择新建
agent/session/manager.ts → prepareNewSession()
    ├─ createSessionLog() → 写 session_start
    ├─ writeSessionMetadata() → 初始化 metadata
    └─ new RunningSession() → 组装统一入口
    ↓
cli/repl.ts → runRepl() → 等待用户输入
```

### 恢复会话流程

```
用户: npm run dev session resume <id>
    ↓
cli/main.ts → 路由到 runResumeSession()
    ↓
agent/session/manager.ts → prepareResumeSession()
    ├─ readSessionEvents() → 读 JSONL
    ├─ rebuildMessages() → 重建上下文
    ├─ openSessionLog() → 追加模式打开日志
    ├─ readSessionMetadata() → 读 turnCount/usage
    └─ new RunningSession(恢复的状态)
    ↓
cli/repl.ts → runRepl(initialMessages=恢复的上下文)
```

### 单轮 Agent Run 数据流向

```
用户输入
    ↓
repl.ts → createUserMessage()
    ↓
RunningSession.recordMessage() → 写 JSONL
    ↓
runAgent() → 主循环
    ├─ provider.streamChat() → 模型请求
    │   ├─ text_delta → UI callback
    │   ├─ tool_call_done → RunningSession.recordToolCall() + UI
    │   ├─ usage → RunningSession.recordUsage()
    │   └─ message_done → 保存完整消息
    ├─ 有工具调用?
    │   └─ ToolExecutor.execute()
    │       ├─ PermissionGate
    │       ├─ 工具执行
    │       └─ RunningSession.recordToolResult() + UI
    ├─ RunningSession.recordMessage(toolResultMessage)
    └─ 循环到模型请求
    ↓
repl.ts → RunningSession.recordTurn() → turnCount++ + 写 metadata
    ↓
等待下一次用户输入
```

---

## 关键设计原则

### 1. 依赖注入，而非全局状态

✅ **正确**：所有依赖通过参数传入
```typescript
function runAgent(input: {
  provider: LlmProvider;
  tools: ToolRegistry;
  toolExecutor: ToolExecutor;
  runningSession: RunningSession;
})
```

❌ **错误**：不要用单例或全局变量
```typescript
// 不要这样做
import { globalProvider } from './singleton';
```

### 2. 单向依赖，严格分层

- CLI → Agent → Infrastructure → Persistence
- 下层永远不知道上层的存在
- 同层之间可以横向依赖，但要谨慎

### 3. 单一职责，一个文件一件事

每个文件应该只有一个改变的理由：

- `running-session.ts` 改变的理由：持久化方式变了
- `run-agent.ts` 改变的理由：主循环调度逻辑变了
- `repl.ts` 改变的理由：终端交互方式变了

### 4. 面向接口，而非实现

所有跨层交互都通过接口：

- `LlmProvider` 接口，而非 `OpenAiCompatibleProvider` 类
- `ToolExecutor` 接收 `ToolDefinition` 接口，而非具体工具类
- `ShellProvider` 接口，而非 `BashShellProvider` 类

### 5. 防腐层：内部抽象优先

外部 SDK 的类型永远不能泄漏到主循环：

✅ **正确**：
```typescript
// 内部抽象
type LlmStreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "tool_call_done"; toolCall: LlmToolCallContent }

// Adapter 负责转换
class OpenAiCompatibleProvider {
  // 把 SDK 的 chunk 转成内部事件
}
```

❌ **错误**：
```typescript
// 主循环里直接出现 SDK 类型
import { ChatCompletionChunk } from 'openai';
```

---

## v0.8 Context Manager 详解（下一个里程碑）

### 为什么需要 Context Manager

当前架构（v0.7）的 `messages` 列表是**无界增长**的：
- 每一轮对话追加新的消息
- 每个工具调用追加 tool_call
- 每个工具结果追加 tool_result
- 模型输出越来越长，最终会**超出 token 上限**

Context Manager 是解决这个问题的核心模块。

---

### 核心能力一览

| 能力 | 职责 | 在流水线中的位置 |
|------|------|-----------------|
| **Token Estimate** | 估算当前 messages 的 token 用量 | 每次模型调用前 |
| **Message Trimming** | 裁剪历史消息，保留关键信息 | 超限前触发 |
| **Tool Result Compression** | 压缩/截断大工具输出 | tool_result 回灌前 |
| **Summary Message** | 生成摘要消息替代历史 | 超限后触发 |
| **State Preservation** | 保留任务状态、todo、plan | 始终保护 |

---

### Token Estimate 详解

**这是整个 Context Manager 的前提和基础——没有它，其他能力都无法工作。**

---

#### 先搞懂：Token 是什么？

Token 是 LLM 处理文本的基本单位：
- **英文**：大约 4 个字符 = 1 token
- **中文**：大约 1.3 个汉字 = 1 token

```
"Hello, world!" → 约 3 tokens
"你好，世界！" → 约 5 tokens
```

每个模型有一个**硬上限**（context window）：
- GPT-4o mini: 128K tokens
- GPT-4o: 128K tokens
- Claude 3.5 Sonnet: 200K tokens

**超过这个数，模型会直接拒绝请求。**

---

#### Token Estimate 是什么？

**直白说：就是在发给模型之前，先算一下当前 messages 有多大。**

```typescript
function estimateTokens(messages: LlmMessage[]): number;
```

**举个实际例子**：

```typescript
const messages = [
  { role: "system", content: "你是一个编程助手" },
  { role: "user", content: "帮我读一下 README.md" },
  { role: "assistant", content: [
    { type: "tool_call", toolCall: { name: "read_file", args: { file: "README.md" } } }
  ]},
  { role: "assistant", content: [
    { type: "tool_result", toolResult: { content: "# LoopForge\n\n这是一个 Agent Harness\n..." } }
  ]}
];

estimateTokens(messages); // 假设返回 456
```

得到 `456` 这个数字后，Context Manager 就能做决策了。

---

#### 为什么这是第一步？

没有 token 估算，就像是开车没有油表：
- ❓ 还剩多少空间？不知道
- ❓ 这次发出去会不会爆？只能赌
- ❓ 需要删多少历史？凭感觉
- ❓ 这个 1MB 的工具结果能不能直接回灌？不知道

**没有测量，就无法管理。**

这就是为什么 `token estimate` 在 roadmap 里是 v0.8 的第一项。

---

#### 三种实现方案（从简单到精确）

| 方案 | 怎么算 | 精度 | 速度 | 什么时候用 |
|------|--------|------|------|------------|
| **字符数粗略估算** | `总字符数 / 4`（英文）或 `/ 1.3`（中文） | ±30% | 极快 | v0.8 初期，先把流水线搭起来 |
| **tiktoken 计数** | 用 OpenAI 的 tiktoken 库做真实分词 | ±5% | 快 | 生产环境 |
| **模型专属分词器** | 用具体模型的官方分词器 | 精确 | 慢 | 极致优化 |

> 💡 **v0.8 第一版就用方案 1**：先算字符数除以一个系数，能跑起来就行。等整个 Context Manager 工作了，再换 tiktoken 提升精度。

---

#### 具体要估算哪些内容？

**消息里的所有东西都消耗 token**，包括：

```typescript
{
  role: "user",           // ← role 字段本身占 token
  content: [              // ← 数组结构占 token
    { 
      type: "text",       // ← type 字段占 token
      text: "你好"        // ← 文本内容占 token
    },
    {
      type: "tool_call",  // ← 工具调用的所有字段
      name: "bash",       // ← 工具名
      args: { ... }       // ← 参数
    }
  ]
}
```

甚至连消息之间的分隔符、JSON 括号，模型都要算进去。

> **粗略估算时可以忽略这些结构开销**，只算文本内容的字符数就行。误差在可接受范围内。

---

#### 接在哪里？在主循环里的位置

```typescript
// src/agent/run-agent.ts
async function runAgent(input) {
  while (true) {
    // ==============================================
    // ↓↓↓ 每次调用模型前，先过 Context Manager ↓↓↓
    // ==============================================
    const { messages: preparedMessages, wasTrimmed } = 
      contextManager.prepareForInference({
        messages: currentMessages,
        maxTokens: model.contextWindowSize,
        reserveForOutput: 4096,  // 留出发言空间
      });

    if (wasTrimmed) {
      // 记录日志：上下文被裁剪了 X tokens
    }
    
    // 然后才发给模型
    const stream = provider.streamChat({ 
      messages: preparedMessages,
      // ... 
    });
    
    // ... 处理 streaming ...
  }
}
```

`prepareForInference` 内部第一行就是：

```typescript
const currentTokenCount = estimateTokens(messages);
```

---

#### 为什么不直接等模型返回错误？

| 方式 | 问题 |
|------|------|
| ❌ 等模型报错 | 已经发出去了，浪费时间和钱，而且错误信息不一定告诉你超限 |
| ❌ 靠 provider 返回的 usage | usage 是调用结束后才返回的，马后炮 |
| ✅ 先发前估算 | 在本地算，0 成本，可以提前做决策 |

**Token Estimate 的价值是「预判」，而不是「事后统计」。**

---

### Context Manager 整体流水线

```
messages[] → Token Estimate → 判断是否超限?
                  ↑               /   \
                  │             否     是
                  │            /         \
                  │        直接用    触发压缩策略
                  │          │       /   |   \
                  │          │  裁剪  摘要  压缩
                  │          │   |    |     |
                  └──────────┴───┴────┴─────┘
                             ↓
                    准备好的 messages[]
```

---

### 关键设计决策

#### 1. 哪些信息必须保留？

| 信息类型 | 保留策略 | 原因 |
|----------|----------|------|
| **System Prompt** | 永远保留 | 定义了 agent 的身份和行为 |
| **最近 N 轮对话** | 完整保留 | 当前执行上下文 |
| **Todo / Plan** | 永远保留 | 任务目标不能丢 |
| **工具结果** | 可压缩/截断 | 大输出往往有冗余 |
| **早期对话** | 可摘要/丢弃 | 相关性随时间降低 |

#### 2. 何时触发压缩？

建议的阈值策略：
- **安全区**：< 70% → 不做任何处理
- **警戒区**：70% ~ 85% → 裁剪更早的历史
- **危险区**：> 85% → 生成 summary，压缩所有早期消息

#### 3. Summary 的风险

⚠️ **Summary 是有损压缩**：
- 模型可能遗漏关键细节
- 摘要本身也消耗 token
- 连续多次摘要会造成信息漂移

**缓解策略**：
- 只在真正需要时才生成摘要
- 保留"不可压缩"的关键信息（todo、plan、关键决策）
- 每次生成摘要后，记录剩余的 token 余量

---

## 演进路线图

### v0.8 Context Manager (下一个里程碑)

```
src/context/
├── system-prompt.ts      # System prompt 组装
├── context-trimmer.ts    # 上下文裁剪
├── summary.ts            # 对话摘要
└── memory.ts             # 长期记忆注入
```

### v0.9 Skill System

```
src/skills/
├── registry.ts           # 技能注册
├── loader.ts             # 技能加载
└── executor.ts           # 技能执行
```

### v1.0 Multi-Agent Orchestration

```
src/orchestration/
├── planner.ts            # 任务规划
├── router.ts             # 子代理路由
└── coordinator.ts        # 结果协调
```

---

## 参考文档

- [阶段实现指南](./stages/) - 各版本的详细设计决策
- [路线图](./roadmap.md) - 长期演进规划
