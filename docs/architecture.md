> 对应版本：v0.17

# AgentLoom 架构文档

## 目录

- [认知架构隐喻](#认知架构隐喻)
- [整体架构](#整体架构)
- [目录结构](#目录结构)
- [分层设计](#分层设计)
- [核心模块详解](#核心模块详解)
- [数据流向](#数据流向)
- [关键设计原则](#关键设计原则)

---

## 认知架构隐喻

AgentLoom 的模块组织以类人智能体隐喻为指导。这个隐喻不是装饰，而是决定目录结构、模块边界和职责划分的核心设计原则。

```
                    ┌─────────────────────────────────┐
                    │        念头（Prompt Assembly）    │
                    │  src/prompt/assembler.ts         │
                    │  把所有信息组装成模型看到的输入    │
                    └──────────┬──────────────────────┘
                               │
           ┌───────────────────┼───────────────────┐
           │                   │                   │
    ┌──────┴──────┐    ┌──────┴──────┐    ┌───────┴──────┐
    │  长期记忆    │    │  工作记忆    │    │   身体/感知   │
    │  src/memory/ │    │src/working- │    │  src/tools/  │
    │             │    │  memory/    │    │  src/shell/  │
    │ 跨会话稳定， │    │             │    │  src/web/    │
    │ 启动时加载   │    │ 每轮变化，   │    │             │
    │             │    │ 有限容量     │    │ 可做的动作、  │
    │ • 项目指令   │    │             │    │ 可用的感官    │
    │ • 经验记忆   │    │ • 对话历史   │    │              │
    │ • 技能包     │    │ • Todo/Plan  │    │ 启动时注册，  │
    │             │    │ • 上下文裁剪 │    │ 整段会话不变  │
    └─────────────┘    └─────────────┘    └──────────────┘
           │                   │                   │
           └───────────────────┼───────────────────┘
                               │
                    ┌──────────┴──────────┐
                    │    神经通路/安全边界  │
                    │  src/llm/           │
                    │  src/permissions/   │
                    │  src/workspace/     │
                    │  src/persistence/   │
                    └─────────────────────┘
```

### 隐喻 → 工程映射

| 隐喻 | 目录 | 特性 | 注入位置 | 缓存 |
|------|------|------|---------|------|
| **长期记忆** | `src/memory/` | 跨会话稳定，启动时加载 | 静态 system prompt，按 priority 排序 | ✅ |
| ├ 配置记忆（项目约定）| `memory/instructions/` | v0.11: AGENTS.md 等 | priority=100 | ✅ |
| ├ 经验记忆（AI 积累）| `memory/episodic/` | v0.12: 自主记忆 | priority=200 | ✅ |
| └ 技能记忆 | `memory/skills/` | v0.13: 任务技能包（注册表 + 内置技能 + 项目技能） | 目录 priority=90；活跃正文 priority=300 | 技能切换时重建 |
| **工作记忆** | `src/working-memory/` | 每轮变化，有限容量 | 动态注入（最新 user 前） | ❌ |
| ├ 对话历史裁剪 | `working-memory/context.*` | v0.8 已有（原 `src/context/`）| messages 主体 | 部分 |
| ├ Todo 状态 | `working-memory/todo/` | v0.9 已有（原 `src/todo/`）| 动态 system 消息 | ❌ |
| └ Plan 状态 | `working-memory/plan.ts` | v0.15.1 预留 | 动态 system 消息 | ❌ |
| **身体/感知** | `src/tools/` `src/shell/` `src/web/` | 启动时注册 | tools 字段传给 provider | ✅ |
| **念头组装** | `src/prompt/` | 每轮调用，编排所有来源 | 输出 ModelInput | — |
| **神经通路** | `src/llm/` | 与模型通信 | — | — |
| **安全边界** | `src/permissions/` `src/workspace/` | 贯穿所有层 | — | — |
| **持久化** | `src/persistence/` | JSONL 日志、元数据 | — | — |

### 隐喻驱动的设计原则

1. **静态 vs 动态的判断标准**：整段会话不变 → 放长期记忆（静态 system 段，享受 prompt caching）；每轮可能变化 → 放工作记忆（动态注入）
2. **优先级排序**：静态 system 段用 priority 数值排序，值越大越靠后（模型注意力越高）。身份/工具规则（10/20/30） < 项目指令（100） < 经验记忆（200） < 技能（300） < 模式提示（500）
3. **念头组装是唯一入口**：`assembleModelInput()` 是把记忆/历史/工具组装成模型输入的唯一地方，`run-agent.ts` 不应自己拼 messages
4. **新增记忆类型的扩展方式**：在 `src/memory/` 下加子目录，实现 `loadXxx(): PromptSection[]`，在 `system-prompt.ts` 的 sources 里加一个字段即可——不改 agent loop、不改 CLI、不改工具

> **注意**：本文档反映 v0.13 完成后的当前架构状态。runtime 契约层、认知架构目录以及按需 Skills 都已到位。

---

## 整体架构

AgentLoom 是一个从零实现的本地编程 Agent Harness。采用分层架构，核心组织原则参考[认知架构隐喻](#认知架构隐喻)：

```
┌─────────────────────────────────────────────────────────────┐
│                    交互入口层 (Entry)                        │
│  ┌─────────┐  ┌────────┐   （未来：Web / TUI / IDE 插件）    │
│  │  main   │  │  repl  │   都用同样的模式：                   │
│  │ (入口)   │  │(纯IO)  │   订阅 runtime 事件 + 输入分发       │
│  └─────────┘  └────────┘                                    │
├─────────────────────────────────────────────────────────────┤
│       Runtime 契约层（v0.11.5，harness 对外唯一 API）        │
│  ┌────────────────────┐  ┌────────────────────────────┐    │
│  │  AgentRuntime      │  │  createRuntime() 工厂       │    │
│  │  - sendUserMessage │  │  内部完成 bootstrap +       │    │
│  │  - clearHistory    │  │  session 准备 + runtime 构造 │    │
│  │  - close           │  │                            │    │
│  │  - events.on()     │  │  RuntimeEvents:            │    │
│  │  - 状态查询方法    │  │  textDelta/toolCall/        │    │
│  │                    │  │  permissionRequested/etc.  │    │
│  └────────────────────┘  └────────────────────────────┘    │
├─────────────────────────────────────────────────────────────┤
│              Agent 核心层 + 念头组装（内核）                  │
│  ┌────────────┐  ┌──────────────┐  ┌──────────────────┐    │
│  │ run-agent  │  │Session Mgr   │  │ Prompt Assembler │    │
│  │ (主循环)    │  │(RunningSession)│  │ (念头组装器)    │    │
│  └────────────┘  └──────────────┘  └──────────────────┘    │
├─────────────────────────────────────────────────────────────┤
│              记忆层（长期记忆 + 工作记忆）                     │
│  ┌────────────────┐  ┌────────────────────────────────┐     │
│  │  长期记忆       │  │  工作记忆                      │     │
│  │  src/memory/   │  │  src/working-memory/           │     │
│  │  instructions/ │  │  context (裁剪/压缩)           │     │
│  │  episodic/ (v12)│  │  todo (状态/注入/恢复)        │     │
│  │  skills/   (v13)│  │  plan (v15.1)                 │     │
│  └────────────────┘  └────────────────────────────────┘     │
├─────────────────────────────────────────────────────────────┤
│                   身体/感知层（基础设施）                      │
│  ┌─────────┐  ┌─────────┐  ┌─────────┐  ┌─────────┐        │
│  │  LLM    │  │  Tools  │  │ Perms   │  │  Shell  │        │
│  │ Provider│  │Registry/│  │  Gate   │  │ Provider│        │
│  │ (神经)   │  │ Executor│  │ (安全)   │  │ (动作)  │        │
│  └─────────┘  └─────────┘  └─────────┘  └─────────┘        │
│  ┌─────────┐  ┌─────────┐  ┌─────────┐                     │
│  │  Web    │  │Workspace│  │ Config  │                     │
│  │ Search  │  │  Path   │  │   Env   │                     │
│  │(外部感知) │  │ (边界)  │(配置)    │                     │
│  └─────────┘  └─────────┘  └─────────┘                     │
├─────────────────────────────────────────────────────────────┤
│                    Persistence 层                           │
│  ┌────────────────┐  ┌──────────────┐  ┌──────────────┐    │
│  │  session-log   │  │ session-meta │  │session-reader│    │
│  │  (JSONL 事件)  │  │  (统计数据)  │  │ (上下文重建)  │    │
│  └────────────────┘  └──────────────┘  └──────────────┘    │
└─────────────────────────────────────────────────────────────┘
```

**关键架构原则**：
- **交互入口只依赖 Runtime 层**——不直接 import agent/tools/llm 等内核模块。所有 harness 能力通过 `AgentRuntime` 类和 `RuntimeEvents` 事件系统访问。
- **Runtime 是黑盒 API 层**——内部完成 bootstrap、会话生命周期、事件多播、权限流程。加新入口（Web/TUI/IDE）只需订阅同一套事件，不改任何内核代码。
- **主循环不再自己拼 messages/tools**——统一调用 Prompt Assembler（念头组装器），Assembler 从长期记忆拿静态段、从工作记忆拿裁剪后的历史和动态注入、从工具注册表拿 schema，拼成最终的 `ModelInput`。

---

## 目录结构

> **状态说明**：以下目录结构反映当前 v0.13 状态。src/runtime/ 是 harness 对外契约层，其余按认知架构组织。

```
src/
├── agent/                    # Agent 核心层（单轮推理主循环）
│   └── run-agent.ts          # Manual Agent Loop（调用 prompt/assembler）
│
├── session/                  # 会话生命周期与状态（v0.11.5 独立为顶层）
│   ├── manager.ts            # 会话工厂 & 查询服务
│   ├── running-session.ts    # 运行时会话上下文（统一持久化入口）
│   └── state-types.ts        # 中立的会话状态类型
│
├── memory/                   # 长期记忆（跨会话稳定，启动时加载，静态 system 段）
│   ├── instructions/         # 项目指令（v0.11：AGENTS.md 等）
│   │   ├── discover.ts       # 文件发现（优先级链、目录遍历）
│   │   ├── load.ts           # 内容加载、截断、结构化输出
│   │   ├── conflict-detect.ts # 启发式冲突检测
│   │   └── types.ts
│   ├── episodic/             # v0.12 Auto-Memory（项目本地四分类记忆）
│   │   ├── discover.ts       # 扫描 .agentloom/memory/<type>/*.md
│   │   ├── load.ts           # frontmatter 解析、2KB/32KB 大小控制
│   │   ├── write.ts          # 主题文件写入 + MEMORY.md 索引维护
│   │   ├── frontmatter.ts    # 最小扁平 frontmatter 编解码
│   │   ├── slug-validator.ts # kebab-case + 路径穿越防护
│   │   ├── size.ts           # UTF-8 字节级安全截断
│   │   └── types.ts
│   └── skills/               # v0.13 任务技能包（注册表 + 内置技能 + 项目技能加载）
│       ├── registry.ts       # SkillRegistry：注册、查找、加载、卸载
│       ├── types.ts          # SkillDefinition、SkillSource 类型
│       ├── bundled/          # 内置技能（code-review/test-writer/refactor/bug-fix）
│       │   ├── registry.ts   # registerAllBundledSkills()
│       │   ├── code-review.ts
│       │   ├── test-writer.ts
│       │   ├── refactor.ts
│       │   └── bug-fix.ts
│       └── project/          # 项目技能（.agentloom/skills/<name>/SKILL.md）
│           ├── discover.ts   # 扫描加载
│           ├── frontmatter.ts # frontmatter 解析
│           └── validate.ts   # 技能名校验
│
├── working-memory/           # 工作记忆（每轮变化，动态注入，有限容量）
│   ├── context.ts            # 上下文裁剪主入口（原 src/context/index.ts）
│   ├── token-estimate.ts     # Token 用量估算
│   ├── group-by-api-round.ts # API round 分组
│   ├── trimmer.ts            # 早期历史裁剪、工具结果压缩
│   ├── todo/                 # Todo 状态管理（原 src/todo/）
│   │   ├── types.ts
│   │   ├── tool.ts           # update_todo 工具实现
│   │   ├── prompt.ts         # 工具使用教育
│   │   ├── inject.ts         # 注入到 messages
│   │   └── extract.ts        # 从历史反向恢复
│   ├── plan.ts               # Plan Mode 状态（v0.15.1 预留）
│   ├── types.ts              # WorkingMemoryAccess 统一接口
│   └── index.ts              # 对外统一入口
│
├── prompt/                   # 念头组装（从记忆/工作记忆/工具组装 ModelInput）
│   ├── system-prompt.ts      # buildStaticSystemPrompt() 静态段组装
│   ├── memory-section.ts     # v0.12 记忆段（priority=200 + 漂移教育）
│   ├── assembler.ts          # assembleModelInput() 完整输入编排
│   └── types.ts              # PromptSection、ModelInput 等类型
│
├── runtime/                  # Runtime 契约层（v0.11.5，harness 对外唯一 API）
│   ├── types.ts              # RuntimeEvents、CreateRuntimeOptions
│   ├── typed-emitter.ts      # 类型安全的 EventEmitter 包装
│   ├── bootstrap.ts          # 全局依赖组装（组合根，runtime 内部实现）
│   ├── agent-runtime.ts      # AgentRuntime 类（封装会话 + 事件分发）
│   └── index.ts              # createRuntime() 工厂 + 公开类型 re-export
│
├── cli/                      # CLI 交互入口（纯 IO 适配器）
│   ├── main.ts               # 命令行入口 & 路由分发
│   ├── repl.ts               # runCliRuntime()：订阅 runtime 事件 + readline 输入
│   └── session/              # session 子命令
│       ├── commands.ts       # 命令类型定义
│       ├── parser.ts         # 命令行参数解析
│       ├── list.ts           # 会话列表展示
│       ├── new.ts            # 新建会话（调 createRuntime）
│       ├── resume.ts         # 恢复会话（调 createRuntime with resumeSessionId）
│       └── replay.ts         # 会话只读回放
│
├── config/
│   └── env.ts                # 环境变量配置读取
│
├── llm/                      # LLM Provider 抽象（神经通路）
│   ├── provider.ts           # LlmProvider 接口定义
│   ├── factory.ts            # Provider 工厂
│   ├── openai-compatible.ts  # OpenAI 兼容协议适配器
│   ├── context-window.ts     # 模型 context window 大小
│   └── message-id.ts         # 消息 id 生成
│
├── permissions/              # 权限系统（安全边界）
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
├── shell/                    # Shell 执行抽象（动作）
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
│   ├── write-memory.ts        # write_memory two-phase 持久记忆工具
│   ├── skill-tool.ts          # v0.13：模型按需加载/卸载技能
│   ├── bash.ts                # Shell 命令执行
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
交互入口层 → Runtime 契约层 → 内核（Agent/Prompt/Memory/Working-Memory/Tools/LLM）
                              ↓
                        基础设施 + Persistence
```

**反向依赖是禁止的**：
- ❌ 内核不能调用交互入口层
- ❌ Persistence 层不能调用 Agent 层
- ❌ 基础设施层不能依赖上层
- ❌ **交互入口层（cli/）不能直接 import 内核模块**（agent/tools/llm 等），只能通过 Runtime 层

### 各层职责边界

| 层级 | 职责 | 不应包含 |
|------|------|----------|
| **交互入口层**（cli/、未来 web/tui/） | 纯 IO 适配：订阅 runtime 事件渲染、收集用户输入、应答权限请求 | 消息状态、agent loop 编排、prompt 组装、内核概念 |
| **Runtime 契约层**（runtime/） | 会话生命周期、事件多播、权限流程、状态查询 API | 具体渲染、UI 交互方式（readline/模态框都不管） |
| **Agent 核心层** | 主循环调度、会话管理、业务状态、统一持久化 | 终端渲染、具体工具实现、直接文件 I/O |
| **Prompt 层** | 静态 system prompt 组装、每轮 ModelInput 编排 | 副作用、UI 回调、模型调用 |
| **记忆层**（memory/、working-memory/） | 提供长期/短期状态与工具，输出结构化数据 | prompt 文本格式化（那是 prompt 层的事）|
| **基础设施层** | 工具实现、Provider 适配、权限策略、路径安全 | 业务流程控制、UI 逻辑 |
| **Persistence 层** | 纯数据读写、文件格式解析 | 业务逻辑、状态计算 |

---

## 核心模块详解

### 1. 交互入口层（CLI）

#### `cli/main.ts` - 入口分发

**职责**：
- 解析命令行参数
- 路由到对应的子命令处理器

**设计原则**：
- 只做分发，不执行业务逻辑
- **v0.11.5 起不再调用 `createAppDependencies`**——bootstrap 由 runtime 层内部完成
- 完全不接触内核概念（AppDependencies/provider/tools 等）

#### `cli/repl.ts` - 纯 IO 适配器

**核心能力**：
- `runCliRuntime(runtime)`：订阅 `AgentRuntime` 事件，把它们渲染到终端
- 用 readline 收集用户输入，转发为 `runtime.sendUserMessage()`
- 处理 `/exit` `/clear` 命令
- 应答 `permissionRequested` 事件（用 readline 问 y/N）

**关键架构决策（v0.11.5）**：

```typescript
// ✅ 正确：CLI 只订阅事件 + 渲染
runtime.events.on("textDelta", (text) => process.stdout.write(text));
runtime.events.on("permissionRequested", (req, res) => {
  askUser(req).then((ok) => (ok ? res.approve() : res.deny()));
});
await runtime.sendUserMessage(userInput);

// ❌ 错误：CLI 不再持有 messages 状态或直接调 runAgent
// let messages = [systemMessage];  // 这些都由 runtime 内部管理
// await runAgent({ messages, ... });
```

#### `cli/session/*.ts` - 子命令处理器

每个子命令一个文件，单一职责：

| 文件 | 职责 |
|------|------|
| `list.ts` | 调用 `getAllSessions()` 获取数据，格式化为表格输出 |
| `new.ts` | 询问"是否继续上次会话"，调 `createRuntime()` + `runCliRuntime()` |
| `resume.ts` | 调 `createRuntime({ resumeSessionId })` + `runCliRuntime()` |
| `replay.ts` | 只读回放会话历史，不启动 agent |

---

### 2. Runtime 契约层（v0.11.5 新增）

`src/runtime/` 是 harness 对外唯一 public API 层，作为所有交互入口和内核之间的防火墙。

#### 设计目的

- **入口即事件订阅者**：CLI/Web/TUI/IDE 都只订阅 `RuntimeEvents`，不直接调用内核
- **内核对入口是黑盒**：入口不需要知道 bootstrap、AppDependencies、runAgent、ToolExecutor 等概念
- **加新入口零内核改动**：写一个新的 `src/web/`，订阅同样的事件即可

#### `runtime/agent-runtime.ts` - AgentRuntime 类

**核心 API**：

```typescript
class AgentRuntime {
  readonly events: TypedEventEmitter<RuntimeEvents>;

  // 状态查询
  getSessionId(): string;
  getMessages(): LlmMessage[];  // 对话历史（不含 system）
  getTodos(): TodoItem[];
  getTurnCount(): number;
  getUsage(): LlmUsage;
  getProjectInstructions(): LoadedProjectInstructions | null;
  getMemory(): LoadedMemory | null;
  getWorkspaceRoot(): string;

  // 操作
  async sendUserMessage(text: string): Promise<void>;
  clearHistory(): void;
  async close(): Promise<void>;
}
```

内部：持有 AppDependencies + RunningSession + history 数组，`sendUserMessage()` 调用 `runAgent()` 并把 6 个 callbacks 直接转发为对应的 runtime 事件。

#### `runtime/types.ts` - 事件契约

10 个 typed 事件（含 v0.12 `memoryWritten`）：

| 事件 | 语义 |
|------|------|
| `textDelta` | 模型流式输出文本增量 |
| `toolCall` | 模型请求工具调用 |
| `toolResult` | 工具执行完成 |
| `usage` | 模型请求完成后的 token 用量 |
| `contextTrimmed` | 上下文被裁剪（wasTrimmed=true 时才有意义） |
| `todoUpdated` | Todo 状态更新 |
| `memoryWritten` | v0.12：write_memory 成功提交，携带结构化 MemoryEntry |
| `permissionRequested` | **需要用户确认权限，携带 `approve()`/`deny()` 应答句柄** |
| `turnComplete` | 一条用户消息处理完成 |
| `error` | provider 错误 |

#### `runtime/typed-emitter.ts` - 类型安全的 EventEmitter

基于 Node 原生 EventEmitter 的泛型包装：
- `on()` 返回 unsubscribe 函数，方便组件卸载时清理
- 支持 `once()` 一次性订阅
- `emit()` 参数类型和事件定义严格匹配

#### `runtime/index.ts` - createRuntime 工厂

```typescript
export async function createRuntime(options: CreateRuntimeOptions = {}): Promise<AgentRuntime> {
  const deps = await createAppDependencies(options.cwd);
  const sessionResult = options.resumeSessionId
    ? await prepareResumeSession(options.resumeSessionId, deps, options.cwd)
    : await prepareNewSession(options.sessionName, deps, options.cwd);
  return new AgentRuntime(deps, sessionResult);
}
```

内部完成 bootstrap、会话准备、runtime 构造——入口只需要调这一个函数。

#### `runtime/bootstrap.ts` - 组合根 (Composition Root)

**设计模式**：依赖注入的组合根

**职责**：
- 读取环境配置
- 创建 Provider 实例
- 创建 Workspace 实例
- 注册所有工具到 ToolRegistry
- 创建 PermissionGate 和 ToolExecutor
- 加载项目指令并预构建静态 System Prompt
- 返回组装好的 `AppDependencies`

**关键原则**：
- 所有依赖在这里一次性创建完成
- **v0.11.5 起放在 `runtime/` 内部**——bootstrap 只被 `createRuntime()` 调用，不对外暴露
- 上层入口（CLI/Web/TUI）不需要知道 AppDependencies 结构，只通过 AgentRuntime 使用

---

### 3. Agent 核心层

Agent 层只有一个文件——单轮推理主循环。会话生命周期由独立的 §4 Session 层管理。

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

---

### 4. Session 层（v0.11.5 独立为顶层）

`src/session/` 管理会话生命周期和状态，独立于 agent 主循环。为什么独立：session 是"跨越多次推理的对话容器"，agent 是"一次推理循环"——session 包含 agent，不是被 agent 包含。

#### `session/manager.ts` - 会话工厂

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
- 内部由 `runtime/index.ts` 的 `createRuntime()` 调用
- 确保创建时的一致性（sessionLog + metadata + runningSession）

#### `session/running-session.ts` - 统一持久化入口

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

#### `session/state-types.ts` - 中立会话状态类型

定义 `SessionState`、`SessionTodoState` 等最小接口，供 `tools/` 和 `working-memory/todo/` 引用而不产生循环依赖。工具通过这些接口访问会话内运行时状态（如 todos），不直接依赖具体业务模块。

---

### 5. Prompt 组装（念头）

#### `prompt/assembler.ts` - 念头组装器

**职责**：这是模型看到什么的唯一真相来源。每次模型调用前，assembler 从长期记忆、工作记忆、工具注册表拉取信息，组装成完整的 `ModelInput`。

```typescript
assembleModelInput({
  model,
  staticSystemPrompt,  // 来自 prompt/system-prompt.ts
  history,             // 来自 RunningSession.messages
  tools,               // ToolRegistry
  workingMemory,       // WorkingMemoryAccess（裁剪、todo 注入等）
  contextWindowSize,
}) → ModelInput { messages, tools, meta }
```

**为什么需要独立的 assembler**：
- 避免 `run-agent.ts` 散落调用 `prepareForInference()` + `injectTodoState()` + `tools.toLlmToolDefinitions()`
- 新增动态注入源（plan mode、memory recall 结果）时只需改 assembler，不改 agent loop
- 可测试：输入 sources，输出 ModelInput，不依赖真实 LLM

#### `prompt/system-prompt.ts` - 静态段组装

**职责**：组装整段会话不变的 system prompt，享受 prompt caching。

```typescript
buildStaticSystemPrompt(sources: SystemPromptSources): LlmMessage
```

各段通过 `PromptSection` 接口按 `priority` 排序拼接：
- priority=10: 核心身份
- priority=20: 工具使用规则
- priority=30: Todo 使用教育
- priority=40: Persistent Memory 写入教育
- priority=45: Skill tool 使用教育（skill 工具注册时）
- priority=90: Available Skills 元数据目录（渐进披露第一层）
- priority=100: Project Instructions（v0.11）
- priority=200: Episodic Memory（v0.12）
- priority=300: Active Skill 完整正文（v0.13，渐进披露第二层）
- priority=500: Mode 提示（Plan Mode 等，v0.15.1）

---

### 6. 记忆层

#### `src/memory/` - 长期记忆

跨会话稳定的知识，启动时加载，注入到静态 system prompt。所有长期记忆模块输出 `PromptSection[]`，由 system-prompt.ts 按 priority 排序。

| 子模块 | 版本 | 职责 |
|--------|------|------|
| `memory/instructions/` | v0.11 | 项目指令文件（AGENTS.md/CLAUDE.md 等），文件发现、冲突检测 |
| `memory/episodic/` | v0.12 | AI 自主积累的经验事实，write_memory 工具写入 |
| `memory/skills/` | v0.13 | 内置/项目任务技能，启动只披露目录，按 `/skill` 或模型工具加载完整正文 |

**关键设计**：长期记忆通常在启动时加载为稳定结构；Skills 是有意识的例外——技能目录启动时加载且稳定，活跃正文按任务切换。加载/卸载时 Runtime 只重建静态 system prompt，并由 `runAgent` 在每个模型 round 前取得最新前缀，因此模型通过工具加载技能后，同一用户任务的下一 round 即可生效。技能状态不写入 session metadata，resume 时默认回到无活跃技能。

#### `src/working-memory/` - 工作记忆

每轮可能变化的有限容量状态，动态注入到 messages 中（最新 user 消息前的独立 system 消息），不享受缓存。

| 子模块 | 版本 | 职责 |
|--------|------|------|
| `working-memory/context.*` | v0.8（原 src/context/）| Token 估算、API round 分组、消息裁剪、工具结果压缩 |
| `working-memory/todo/` | v0.9（原 src/todo/）| Todo 状态管理、update_todo 工具、注入、从历史恢复 |
| `working-memory/plan.ts` | v0.15.1 | Plan Mode 状态和提示 |

**统一入口** `working-memory/index.ts` 导出 `WorkingMemoryAccess` 接口，assembler 调用它来完成裁剪和动态注入，不需要知道里面有 todo 还是 plan。

---

### 7. Persistence 层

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

### 8. 基础设施层（身体/感知/神经通路）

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

### 新建会话流程（v0.11.5）

```
用户: npm run dev
    ↓
cli/main.ts → parse args → runNewSessionFlow()
    ↓
cli/session/new.ts → getLastSession() → 询问是否继续?
    ↓ 选择新建
runtime/index.ts → createRuntime({ sessionName })
    ├─ createAppDependencies()（内部）
    │   ├─ 初始化 provider/workspace/tools/permissions
    │   ├─ 加载 AGENTS.md 项目指令
    │   └─ 预构建 staticSystemMessage
    ├─ prepareNewSession()（内部）
    │   ├─ createSessionLog() → 写 session_start
    │   ├─ writeSessionMetadata() → 初始化 metadata
    │   └─ new RunningSession() → 组装统一持久化入口
    └─ new AgentRuntime(deps, sessionResult)
    ↓
cli/repl.ts → runCliRuntime(runtime)
    ├─ 订阅 runtime.events 事件（textDelta/toolCall/permissionRequested/...）
    ├─ 显示启动 banner
    └─ 等待用户输入 → 转发到 runtime.sendUserMessage()
```

### 恢复会话流程（v0.11.5）

```
用户: npm run dev session resume <id>
    ↓
cli/main.ts → 路由到 runResumeSession(sessionId, cwd)
    ↓
runtime/index.ts → createRuntime({ resumeSessionId: sessionId, cwd })
    ├─ createAppDependencies()（内部）
    └─ prepareResumeSession(sessionId, deps)（内部）
        ├─ readSessionEvents() → 读 JSONL
        ├─ rebuildMessages() → 重建上下文
        ├─ openSessionLog() → 追加模式打开日志
        ├─ readSessionMetadata() → 读 turnCount/usage
        └─ new RunningSession(恢复的状态)
    ↓
cli/repl.ts → runCliRuntime(runtime)（同新建流程）
```

### 单轮 Agent Run 数据流向（v0.11.5）

```
用户输入
    ↓
cli/repl.ts → runtime.sendUserMessage(text)
    ↓
runtime/agent-runtime.ts
    ├─ 构造 userMessage，push 到 history
    ├─ RunningSession.recordMessage() → 写 JSONL
    ├─ 首次消息自动命名会话
    ├─ 构造 toolExecutionContext（权限请求转为 permissionRequested 事件）
    └─ runAgent() → 主循环
        ├─ assembleModelInput() → 拼接 messages + 裁剪 + 注入 todo + 导出 tools
        ├─ provider.streamChat() → 模型请求
        │   ├─ text_delta → onTextDelta → emit "textDelta"
        │   ├─ tool_call_done → RunningSession.recordToolCall() + emit "toolCall"
        │   ├─ usage → RunningSession.recordUsage() + emit "usage"
        │   └─ message_done → 保存完整消息
        ├─ 有工具调用?
        │   └─ ToolExecutor.execute()
        │       ├─ PermissionGate 决策
        │       ├─ 需要确认时 → emit "permissionRequested"（含 approve/deny 句柄）
        │       │   ↓ CLI 层用 readline 询问用户，调 approve()/deny()
        │       ├─ 工具执行
        │       └─ RunningSession.recordToolResult() + emit "toolResult"
        └─ 循环到模型请求
    ↓
runtime 更新 history、RunningSession.recordTurn()、emit "turnComplete"
    ↓
CLI 事件监听器完成最后一段渲染，等待下一次用户输入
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
    { type: "tool_result", toolResult: { content: "# AgentLoom\n\n这是一个 Agent Harness\n..." } }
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
src/memory/skills/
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
