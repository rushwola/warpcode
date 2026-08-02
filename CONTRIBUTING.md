# Contributing to Warpcode

感谢考虑贡献！Warpcode 是一个学习型开源项目——我们欢迎各种形式的帮助，但请先读一下这份指南。

## 项目定位

Warpcode 从零手写一个 coding agent harness，**刻意不使用** LangChain、LlamaIndex、AutoGen、CrewAI、SDK tool runner 等 agent 框架。模型 SDK 只作为 API 通信层；agent loop、tool execution、permissions、context management、memory、skills、hooks、subagent 等核心机制都在本仓库中自行实现。

如果你的 PR 引入了这类框架来实现核心 harness 行为，它不会被合并。详见 [docs/philosophy.md](docs/philosophy.md)。

## 开发环境

- Node.js ≥ 22
- npm

```bash
git clone https://github.com/rushwola/agent-loom.git
cd agent-loom
npm install
cp .env.example .env   # 填入 API key 等配置
npm run dev            # 跑起来看看
```

常用命令：

```bash
npm run typecheck      # TypeScript 类型检查
npm test               # vitest watch 模式
npm test -- --run      # 单次运行所有测试
npm run build          # 编译到 dist/
npm run dev -- doctor  # 诊断配置/环境问题
```

## 项目架构速览

三层架构（详见 [docs/architecture.md](docs/architecture.md)）：

```
src/entrypoints/   CLI/TUI 等交互入口（只依赖 src/runtime/）
src/runtime/       AgentRuntime + TypedEventEmitter（harness 对外契约）
src/               内核：agent/prompt/memory/working-memory/tools/llm/...
```

**架构约束**：`src/entrypoints/` 不能直接 import 内核模块（`src/agent/`、`src/tools/` 等），必须经过 `src/runtime/`。

## 代码规范

### 注释用中文

这是硬性要求——所有解释"为什么"的注释、JSDoc、模块说明都用中文。代码标识符（变量、函数、类名）用英文。给模型的 system prompt / 工具描述是英文（指令遵循稳定性）。

### 其他约定

- 不引入不必要的依赖；能用 Node 内置模块就用
- 每个新阶段先写 `docs/stages/v<version>-<name>.md` 设计文档
- 新功能要有测试；bug fix 要加回归测试
- 错误消息对用户友好；用户面错误优先用 `AgentLoomError` 并带 `hint`
- 保持模块边界清晰，entrypoint 不绕过 runtime

## 提交与 PR

- Commit message 参考现有风格（`feat: v0.x ...`、`fix: ...`、`docs: ...`），不强制 Conventional Commits
- Fork → branch → PR；CI 必须全绿
- 大改动（新模块、架构变更）请先开 issue 讨论，避免白费功夫
- PR 描述写清楚"做了什么 / 为什么"，勾上 checklist

## 报告 bug

- 用 GitHub Issues 的 bug report 模板
- 贴上 `warpcode doctor --json` 的输出
- 写清复现步骤、期望/实际行为、操作系统和 shell 类型

## 安全漏洞

**不要**在公开 issue 披露。见 [docs/security.md](docs/security.md#报告安全漏洞)。

## 行为准则

参与本项目请保持友善和建设性。就事论事，尊重不同经验水平的贡献者。
