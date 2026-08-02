# AgentLoom Permission Harness 设计原则

本文档记录 AgentLoom 权限系统的长期设计原则。v0.5 会实现最小 Permission Harness，后续 bash、MCP、hooks、subagent、IDE 等能力都应在这个边界上继续扩展。

## 为什么需要权限系统

Agent harness 中，模型可以提出工具调用意图，但不能自动获得执行权。

```text
LLM tool_call
  ↓
Permission Harness
  ↓
ToolExecutor
  ↓
Workspace / Bash / External tools
```

权限系统的核心职责是把两件事分开：

- **模型意图**：模型认为下一步应该做什么，例如编辑文件、运行命令、调用外部工具。
- **用户授权**：harness 是否允许这个操作真正发生。

这个分离非常重要。模型输出不等于用户授权，尤其是文件写入、命令执行、删除、网络请求、MCP 工具调用等具有副作用的操作。

## v0.4 的最小确认为什么不够

v0.4 的 `edit_file` / `write_file` 已经实现了写入前 diff preview 和用户确认，但确认逻辑仍然在具体工具内部：

```text
edit_file / write_file
  ↓
生成 diff
  ↓
requestApproval
  ↓
workspace.writeFile
```

这适合最小文件编辑阶段，但不适合作为长期权限架构：

- 权限逻辑散落在具体工具中，后续 bash、MCP、delete 等工具无法复用。
- 没有统一的 allow / confirm / deny 决策结构。
- 用户拒绝、策略拒绝、工具输入错误等情况难以统一记录。
- 入口交互层容易被 CLI prompt 绑定，未来 TUI / IDE / SDK 难以复用。
- 权限模式（例如 dontAsk、acceptEdits）没有统一入口。

因此 v0.5 需要把权限判断上移到 ToolExecutor 前的统一门控层。

## 目标架构

v0.5 开始，权限系统采用最小 two-phase tool API：

```text
LLM tool_call
  ↓
ToolExecutor
  ↓
PermissionGate.checkToolCall(toolCall, tool, context)
  ↓
如果工具调用级 deny：生成 permission denied tool_result，不执行工具
  ↓
如果工具有 prepare：tool.prepare(input, context)
  ↓
PreparedToolAction(prompt, commit)
  ↓
PermissionGate.checkPreparedAction(prompt)
  ↓
allow / 用户确认：preparedAction.commit()
  ↓
deny / 用户拒绝：生成 permission denied tool_result，不执行 commit
  ↓
如果工具没有 prepare：tool.run(input, context)
  ↓
tool_result 回灌模型
```

这个流程把“准备可确认的动作”和“提交副作用”分开。文件编辑工具可以在 `prepare` 阶段读取文件、检查 staleness、生成候选内容和 diff preview；ToolExecutor 拿到 PreparedToolAction 后统一做权限确认；只有确认通过后才调用 `commit` 写入文件。

职责边界：

- `ToolExecutor`：工具执行统一入口，负责调用 PermissionGate、执行 `prepare`、处理用户确认，并在允许后调用 `commit` 或 `run`。
- `PermissionGate`：只做权限决策，不执行业务工具，不直接读写文件。
- `ToolDefinition.prepare`：可选的预执行阶段，用于生成 diff preview、command preview 等确认材料，不提交副作用。
- `PreparedToolAction.commit`：用户确认后才执行真正副作用，例如写文件或运行命令。
- `ToolDefinition.run`：简单工具的直接执行入口，适合只读工具或无需 preview 的工具。
- `InteractionPort / AskUser`：负责把确认请求呈现给用户，CLI / TUI / IDE 可以有不同实现。
- `Workspace`：继续负责 path safety 和文件系统边界，不能被权限模式绕过。

## 核心概念

### PermissionDecision

PermissionDecision 是权限系统对“一次具体工具调用”做出的结构化判断结果。它告诉 ToolExecutor：这次工具调用应该直接执行、先询问用户，还是直接拒绝。

权限决策不应该是 boolean，而应该是带原因的三态结果。

`PermissionBehavior` 是权限系统最基础的行为枚举，表示一次工具调用应该如何处理：`allow` 表示直接执行，`confirm` 表示先询问用户，`deny` 表示直接拒绝。它会被 `PermissionDecision`、权限规则和配置文件共同复用，避免到处重复写散落的字符串联合类型。

```ts
export type PermissionBehavior = "allow" | "confirm" | "deny";

export type PermissionDecision =
  | {
      behavior: "allow";
      decisionReason: string;
    }
  | {
      behavior: "confirm";
      message: string;
      decisionReason: string;
    }
  | {
      behavior: "deny";
      message: string;
      decisionReason: string;
    };
```

三种行为的含义：

- `allow`：直接执行工具，不需要询问用户，例如只读工具 `read_file`。
- `confirm`：工具可能有副作用，需要通过 AskUser / InteractionPort 询问用户，用户确认后才执行。
- `deny`：直接拒绝，不执行工具，也不询问用户，例如危险命令或命中硬安全规则的操作。

`message` 和 `decisionReason` 的用途不同：

- `message` 是人类可读说明，适合展示给用户，也适合作为拒绝类 `tool_result.content` 回灌给模型，让模型知道为什么工具没有执行。
- `decisionReason` 是机器可读的稳定原因码，适合写入 `tool_result.metadata`、session log、测试断言和调试工具，不建议作为主要正文直接给模型。

为什么需要 `decisionReason`：

- CLI / TUI 可以解释为什么要询问用户。
- session log 可以记录权限决策过程。
- 用户拒绝或策略拒绝后，模型能收到更明确的 tool_result。
- 调试权限规则时，不需要从字符串结果里猜原因。

### PermissionPolicy

PermissionPolicy 是权限策略，也就是一组“默认规则”。它不表示某一次工具调用的最终结果，而是告诉 PermissionGate：在通常情况下，某类工具或某类输入应该倾向于 `allow`、`confirm` 还是 `deny`。

可以把它理解成权限系统的规则表：

```text
工具调用 + 工具输入 + 当前策略
  ↓
PermissionGate 根据 PermissionPolicy 生成 PermissionDecision
```

例如，策略可以规定：只读工具默认允许，写入工具默认需要确认，危险 bash 命令默认拒绝。

PermissionPolicy 是一组规则，用来判断某类工具调用默认应该如何处理：

```text
read_file / list_files / glob / grep → allow
edit_file / write_file               → confirm
bash                                 → confirm
危险 bash                            → deny
```

v0.5 可以先实现最小规则，不需要复制成熟工具里的复杂多层配置合并。

### PermissionMode

PermissionMode 表示当前 session 的总体权限工作模式。它和具体规则不同：

- **PermissionPolicy**：这个工具调用通常应该 allow / confirm / deny。
- **PermissionMode**：当前运行模式如何处理这些决策。

建议 v0.5 先定义最小集合：

```ts
export type PermissionMode =
  | "default"
  | "dontAsk"
  | "acceptEdits"
  | "bypassPermissions";
```

各模式语义：

#### default

`default` 是默认交互模式，也是最适合日常开发的安全基线。

行为：

- 只读工具直接 `allow`。
- 文件编辑、文件写入、普通 bash 等有副作用操作保持 `confirm`，需要用户确认。
- 命中危险规则的操作保持 `deny`。

典型场景：

- 日常本地开发。
- 用户希望 agent 可以做事，但每次有副作用前都能看到确认。
- 新项目、陌生仓库、尚未完全信任模型输出时。

#### dontAsk

`dontAsk` 是非交互 / 禁止打扰模式。

行为：

- 原本 `allow` 的操作仍然执行，例如只读工具。
- 原本 `confirm` 的操作会转成 `deny`，因为当前模式不允许询问用户。
- 原本 `deny` 的操作仍然拒绝。

典型场景：

- 无头运行、CI、脚本化任务。
- 用户暂时不想被任何确认 prompt 打断。
- 只允许 agent 做读取、搜索、总结等无副作用工作。

注意：`dontAsk` 不是“自动同意”，而是“不能问就拒绝”。

#### acceptEdits

`acceptEdits` 是自动接受文件编辑确认的模式，类似“自动接受编辑”。

行为：

- 只读工具仍然 `allow`。
- `edit_file` / `write_file` 这类文件编辑确认可以从 `confirm` 调整为 `allow`。
- bash、外部命令、网络操作等非文件编辑操作不应因为 `acceptEdits` 自动放行，仍按默认策略确认或拒绝。
- path safety、read-before-write、staleness check(过期检查)、敏感路径检查仍然必须执行。

典型场景：

- 用户正在密集做代码修改，愿意减少每次 diff 确认的打断。
- 仓库可信、任务明确、用户希望提高编辑效率。
- 只想自动接受文件编辑，不想自动运行命令。

注意：`acceptEdits` 不是“允许模型任意写文件”。它只跳过普通文件编辑确认，不跳过硬安全边界。

#### bypassPermissions

`bypassPermissions` 基本等价于常说的 YOLO 模式：尽量跳过普通权限确认，让 agent 自动执行原本需要确认的操作。

行为：

- 只读工具直接 `allow`。
- 普通 `confirm` 操作可以调整为 `allow`，例如文件编辑、普通 bash。
- 硬安全规则产生的 `deny` 仍然必须拒绝。
- workspace root path safety、敏感路径检查、危险命令拒绝等不能被绕过。

典型场景：

- 高度信任的本地实验环境。
- 测试 harness 行为、跑端到端 demo。
- 用户明确愿意用更高风险换更少打断。

注意：`bypassPermissions` 绕过的是普通确认，不是关闭所有安全机制。AgentLoom 不应实现真正“无保护裸奔”的模式。

### PermissionMode 与 Agent Runtime Mode 的边界

`default`、`dontAsk`、`acceptEdits`、`bypassPermissions` 主要都是 PermissionMode：它们只改变“单次工具调用”的权限处理方式，也就是把某个基础行为解释成 `allow`、`confirm` 或 `deny`。

但工业界的 coding agent 里还有另一类更高层的模式，它们不只是权限模式，而是 Agent Runtime / Workflow Mode。这类模式会改变 agent 的目标、prompt、上下文策略、todo 状态、验证循环、执行节奏或子 agent 编排。

| 类型 | 例子 | 核心问题 | 典型影响范围 |
| --- | --- | --- | --- |
| PermissionMode | `default` / `dontAsk` / `acceptEdits` / `bypassPermissions` | 这一次工具调用要不要执行、要不要确认？ | PermissionGate、ToolExecutor、AskUser |
| Agent Runtime / Workflow Mode | `plan` / `review` / `debug` / `verify` / `fix` / `refactor` / `migration` / `security-review` / `teach` / `autonomous` | agent 当前应该怎样工作？目标是什么？是否进入执行阶段？ | system prompt、todo、context、工具策略、验证循环、subagent、UI 状态 |

这些 Runtime Mode 可以通过 PermissionGate 限制工具调用，但不应该实现为 PermissionMode 本身。否则 Permission Harness 会变成“所有模式管理器”，失去清晰边界。

#### plan mode 的位置

plan mode 是最典型的 Runtime Mode。它和 PermissionMode 有关系，但不应该被简单理解为一种普通权限模式。

- PermissionMode 解决：某个工具调用是否允许执行。
- plan mode 解决：当前 agent 是否处于“只规划、不执行”的阶段，计划是否需要用户批准，批准后如何从 planning 切换到 execution。

因此，plan mode 会影响权限决策，但不止是权限决策。例如 plan mode 下可以通过 PermissionGate 禁止 `edit_file` / `write_file` / `bash`，但它还需要额外管理：

- 计划内容
- todo state
- 用户是否批准计划
- planning → execution 的阶段切换
- 计划批准后哪些操作可以继续执行
- 上下文里如何保留计划和任务状态

完整 plan mode 更适合放到 v0.9 Plan & Todo。v0.5 可以在类型和架构上避免阻碍 plan mode，但不把它作为交付范围。

#### 其他未来 Runtime / Workflow Mode

后续可以逐步引入更多 Runtime / Workflow Mode，但它们都不应直接塞进 v0.5 PermissionMode：

- `review`：只审查代码或 PR，不主动修改文件；常用于 code review。
- `read-only` / `research`：只读取、搜索和总结，不做任何副作用操作。
- `debug`：专注于定位问题、形成假设和验证原因，不一定立刻修改。
- `verify`：专注于运行测试或检查结果，生成验证报告。
- `fix` / `repair`：以修复 bug 或让测试通过为目标，通常需要读取、编辑、验证循环。
- `refactor`：以改善结构且保持行为不变为目标，需要更严格的验证。
- `migration`：批量迁移 API、框架或调用点，通常需要分批修改和验证。
- `security-review`：专注于安全审查，通常限制写入和外部副作用。
- `teach` / `explain`：面向学习和解释，通常只读或极少修改。
- `autonomous`：长时间自主循环执行，需要预算、最大轮数、上下文管理、todo 和权限共同约束。

这些模式可能会改变 PermissionGate 的默认策略，例如 review mode 禁止写入、verify mode 允许安全测试命令、autonomous mode 配合 acceptEdits 和预算控制。但它们还涉及 prompt、状态、context、验证和 UI，因此应在后续 runtime、skills、todo、bash、context、subagent 阶段逐步实现。

### PermissionPolicy 与 PermissionMode 如何组合

权限决策可以理解为两步：

1. `PermissionPolicy` 先根据 `toolName`、工具输入和默认规则，得到基础 `behavior`。
2. `PermissionMode` 再根据当前运行模式，对这个基础 `behavior` 做解释或调整，得到最终 `PermissionDecision`。

例如，`edit_file` 的默认策略是 `confirm`。在不同模式下，它会被解释成不同结果：

- `default`：保持 `confirm`，询问用户。
- `dontAsk`：转成 `deny`，因为当前模式不允许询问用户。
- `acceptEdits`：转成 `allow`，但仍然必须通过 path safety、read-before-write、staleness check 等硬安全检查。
- `bypassPermissions`：普通确认可转成 `allow`，但仍不能绕过 hard safety deny。

| 工具 / 默认行为 | default | dontAsk | acceptEdits | bypassPermissions |
| --- | --- | --- | --- | --- |
| `read_file` / `allow` | `allow` | `allow` | `allow` | `allow` |
| `list_files` / `allow` | `allow` | `allow` | `allow` | `allow` |
| `glob` / `allow` | `allow` | `allow` | `allow` | `allow` |
| `grep` / `allow` | `allow` | `allow` | `allow` | `allow` |
| `edit_file` / `confirm` | `confirm` | `deny` | `allow` | `allow` |
| `write_file` / `confirm` | `confirm` | `deny` | `allow` | `allow` |
| `bash` / `confirm` | `confirm` | `deny` | `confirm` | `allow` |
| 危险 `bash` / `deny` | `deny` | `deny` | `deny` | `deny` |

注意：`PermissionMode` 只能调整普通权限策略的处理方式，不能绕过硬安全边界。workspace root path safety、sensitive path check、危险命令 deny、read-before-write、staleness check 等都不应因为切换模式而失效。

## 权限检查顺序

建议采用从硬约束到软策略的顺序：

```text
1. Tool 是否存在 / input 是否基本合法
2. Workspace hard safety，例如 path traversal 永远拒绝
3. Sensitive path check，例如 .git / .env / .agentloom 配置
4. Tool-specific permission check，例如危险 bash 命令分类
5. PermissionPolicy 规则匹配
6. PermissionMode 调整决策
7. 如需 confirm，通过 AskUser / InteractionPort 请求用户确认
8. 允许后才执行 tool.run
```

关键原则：

> PermissionMode 只能影响是否询问用户，不能绕过底层安全边界。

例如 `acceptEdits` 可以跳过文件编辑确认，但不能跳过：

- workspace root path safety
- read-before-write
- staleness check
- 目标是目录时拒绝写入
- 敏感路径检查

## AskUser / Permission Interaction 边界

权限系统不应该直接调用：

```ts
readline.question(...)
console.log(...)
process.stdin
process.stdout
```

这些属于入口交互层。

建议 v0.5 把 v0.4 的 `requestApproval` 升级为更通用的 permission interaction：

```ts
export type PermissionPrompt = {
  toolName: string;
  message: string;
  diff?: string;
  command?: string;
};

export type PermissionPromptResult = {
  status: "approved" | "rejected";
};
```

CLI 可以实现为：

```text
Approve edit to README.md? [y/N]
```

未来 TUI / IDE 可以用按钮、面板、diff view 等方式实现同一个抽象。

## 配置文件

v0.5 roadmap 计划引入：

```text
.agentloom/config.json
```

建议先使用项目级最小配置：

```json
{
  "permissions": {
    "defaultMode": "default",
    "modes": {
      "default": {
        "rules": [
          { "tool": "read_file", "behavior": "allow" },
          { "tool": "edit_file", "behavior": "confirm" },
          { "tool": "write_file", "behavior": "confirm" }
        ]
      },
      "acceptEdits": {
        "rules": [
          { "tool": "edit_file", "behavior": "allow" },
          { "tool": "write_file", "behavior": "allow" }
        ]
      }
    }
  }
}
```

配置语义：

- `defaultMode` 是项目默认权限模式，不等于不可更改的当前模式；未来 CLI 参数或 session 命令可以覆盖它。
- `modes` 可以为不同 PermissionMode 配置不同规则。
- 运行时选择哪个 mode，就只加载该 mode 下的 rules，再追加内置默认规则。
- 不应该把所有 mode 的 rules 一次性混在一起。

v0.5 暂不需要实现：

- user / project / local 多层配置合并
- 规则迁移
- 权限规则 UI
- 自动记住用户选择

这些可以在权限系统稳定后再逐步加入。

## 用户拒绝如何反馈给模型

用户拒绝不是 CLI 私有事件，必须回灌给模型。

推荐 tool_result：

```ts
{
  content: "Permission denied by user for edit_file README.md.",
  isError: true,
  metadata: {
    permission: {
      behavior: "deny",
      decisionReason: "user_rejected"
    }
  }
}
```

这样模型可以继续推理：

- 说明没有修改文件。
- 提供替代方案。
- 询问用户是否希望调整修改。

## 与 plan mode 的关系

plan mode 和 permission mode 相关，但不是同一个东西。

- Permission Harness 解决：这个工具调用是否允许执行？
- Plan Mode 解决：当前阶段是否应该只规划，不执行修改？

完整 plan mode 需要结构化计划、用户批准计划、todo state 和执行阶段切换，因此不建议在 v0.5 实现。v0.5 可以在 `PermissionMode` 设计中避免阻碍未来 plan mode，但不要把 plan mode 作为本阶段交付范围。

## 与 acceptEdits 的关系

`acceptEdits` 可以作为 v0.5 的可选模式，但必须语义清晰：

```text
acceptEdits = 已通过安全检查后，跳过文件编辑的人类确认步骤
```

它不是：

```text
acceptEdits = 允许模型任意写文件
```

因此即使开启 `acceptEdits`，仍然必须保留：

- workspace path safety
- read-before-write
- staleness check
- sensitive path check
- 工具输入校验

## 暂不做

v0.5 不应照搬成熟工具的全部复杂度。本阶段明确不做：

- AI 权限分类器 / auto mode
- 完整 plan mode
- 多层 user / project / local 配置合并
- 权限规则管理 UI
- 完整 bash sandbox
- MCP permission
- 自动记住用户对某类操作的选择

## 最小验收标准

v0.5 完成时，应满足：

- ToolExecutor 在执行工具前统一调用 PermissionGate。
- 只读工具默认 allow。
- `edit_file` / `write_file` 默认 confirm。
- 用户拒绝后，模型收到 error tool_result。
- `dontAsk` 模式下，需要 confirm 的操作自动 deny。
- `.agentloom/config.json` 可以配置最小 permission mode / rules。
- 权限交互不直接绑定具体 CLI prompt，至少通过一个抽象接口调用。
- `npm test -- --run` 与 `npm run typecheck` 通过。
