# Jingluo System（中医经络式 Harness 架构）

> **文档状态**：草案 v0.1（v1.3 经络改造前的概念工作区）
> **适用版本**：v1.3 起所有涉及经络改造的版本
> **文档定位**：harness 中医概念的**唯一概念基础**。所有后续讨论、实现、词汇表都以此文档为准。
> **实现规格**：`docs/stages/v1.3-jingluo-system.md`（v1.3 落地时另起，本文档不描述代码）

---

## 1. 设计初衷

### 1.1 v1.2.2 暴露的问题

到 v1.2.2 Reference 跨项目落地，harness 已经覆盖了完整的核心能力（agent loop、文件读写、bash、权限、MCP、LSP、Reference、Project Index），但代码组织上出现了一个越来越刺眼的症状：

- **面条代码**：跨组件的横切关注点（log / permission / retry / metric / intercept）散落在每个组件的调用栈内部，没有统一的接入位置
- **黑盒组件**：很多内部状态（FileIndex 重建历史、frecency 变化、PermissionGate 决策路径、LSP server 生命周期）外部无法观察，想调试只能加 `console.log` 然后重启
- **不可干预**：运行中想"让这次 `bash` 走 deny"、"替换 `lsp_diagnostics` 的返回"、"强制给某个工具返回固定结果"，现在都没办法——只能改 PermissionMode 然后看运气
- **原因**：项目初期（v0.x）没有对整个项目做清晰的组件划分边界，每个组件自己管自己的 cross-cutting concerns，叠加到 v1.2.2 已经无法整体把握

### 1.2 哲学依据

[docs/philosophy.md](philosophy.md) 已经建立了"harness = 人"的隐喻系统：

- **脑**（agent loop）— 推理中枢
- **记忆**（memory）— 长期与工作记忆
- **神经**（signal / AbortSignal）— 信号通路
- **内分泌**（permission）— 调节反馈

这些都是**上层子系统**。要让人体可理解、可调治，光有"五脏六腑"还不够——还需要一个把它们连成整体的**底层通道**。

中医给我们的答案：**经络**。气血运行的通道，是五脏六腑相互联络、共同调节的物质基础。

### 1.3 改造目标

v1.3 (Plugin System) 这个里程碑原本是"加新功能"，但现在我们把它升级为**架构调整的契机**：

- **共同底层通道**：把所有跨子系统的交互（agent loop ↔ tools ↔ LSP ↔ bash ↔ memory ↔ permission ↔ user）统一抽到"经络"层
- **可观察 / 可控制**：经络上的每个**穴位**都是标准接入点，能 log、能 trace、能 intercept、能 replace、能 inject
- **挂载而非渗透**：现有组件不再"自己管 cross-cutting"，而是"挂载到经络的某个穴位上"，跨切关注点统一在穴位层实现
- **Plugin 作为应用层**：原 v1.3 Plugin System 不是独立概念，而是"挂到经络某穴位上的代码包"——经络模型天然包含 Plugin

### 1.4 改造范围

| 项 | 决定 |
|---|---|
| 引入深度 | （待 Q 决定——见第 8 节） |
| 经络主线数量 | （待 Q2 决定） |
| 现有子系统如何映射 | （待 Q4 决定） |
| v0.14 Hooks 的命运 | （待 Q5 决定） |
| 实施分支 | `v1.3/jingluo-system`（当前分支） |
| 完全改造 vs 试点先行 | （待定——倾向试点两条最痛的经络先做） |

---

## 2. 中医概念映射

> 待 Q1（气血流是什么）+ L 深度选择后填充。

我们要从中医借什么、怎么映射到软件，先空着。等第 8 节的几个问题答完，这里填最终的映射表。

候选映射：

| 中医概念 | 候选软件映射 | 状态 |
|---|---|---|
| 五脏六腑 | 上层子系统（脑/记忆/权限/...） | 待定 |
| 气血 | 经络里流动的数据 / 信号 / 控制 | Q1 决定 |
| 十二正经 | 主要交互通道 | Q2 决定数量 |
| 奇经八脉 | 特殊枢纽通道（meta / plugin） | Q2 决定 |
| 穴位 | 通道上的标准接入点 | Q3 决定 |
| 经别 / 经筋 / 皮部 | 子通道 / 浅层通道 | 暂未讨论 |
| 阴阳 | 静态 vs 动态、入 vs 出 | 暂未讨论 |
| 五行 | 系统间相互作用模式 | 暂未讨论 |

---

## 3. 命名约定

### 3.1 TCM 词汇 pinyin 映射（已锁定）

| 中文 | 英文（pinyin） | 决定日期 |
|---|---|---|
| 经络 | **Jingluo** | 2026-08-22 |
| 经 | Jing | 2026-08-22 |
| 络 | Luo | 2026-08-22 |
| 气 | Qi | 2026-08-22 |
| 血 | Xue | 2026-08-22 |
| 穴位 | Xuewei | 2026-08-22 |
| 针灸 | Zhenjiu | 2026-08-22 |

**决定理由**：坚持 TCM pinyin 直译，让代码即文档——看 `Jingluo.handle()` 就能感受到"harness = 人"的隐喻系统。代价是新人 / 非 TCM 背景贡献者需要花一点时间熟悉词汇表；这是架构师审美取向的取舍。

### 3.2 经络英文名约定

每条具体经络：`Jingluo` + 描述符

- 例：`tool-jingluo` / `llm-jingluo` / `meta-jingluo`
- 中文：中医正经名（如 `手太阴肺经`、奇经）或自创名（如 `agent-loop 经`）
- 代码标识：kebab-case 后缀（`tool-jingluo.ts`）或 PascalCase 类名（`class ToolJingluo`）

### 3.3 待定义（具体穴位英文名）

每个具体穴位**有两个名字**（按用户指示：中文名完全引入中医概念，英文名到时候再定）：

- **中文名**：完整引入中医穴位（如 `合谷` / `曲池` / `气海` / `命门`）
- **英文名**：定义该穴位时确定（功能语义导向）

候选英文命名风格（待届时选）：
- 短横线 kebab-case：`tool-dispatch`、`permission-check`
- camelCase：`toolDispatch`、`permissionCheck`
- 拼音：`hegu`、`quchi`（晦涩，不推荐）

### 3.4 代码命名规则（草案）

- **类型 / 接口 / 类名**：PascalCase + Jingluo 派生（如 `class ToolJingluo` / `interface Jingluo<Tool>`）
- **变量 / 文件名**：kebab-case 后缀（如 `tool-jingluo.ts`、`toolJingluo.handle()`）
- **注释 / 文档**：中文
- **类型系统标识**：通过 TypeScript generics 或 branded types 表达"某 Jingluo 上的某穴位"

---

## 4. 核心抽象

### 4.1 经络（Jingluo）

> 待 Q1 + Q2 决定后填充。

经络是类型化的组件间通道（typed pipeline）。每条经络有：
- 明确的**起点**和**终点**
- 明确的**流向**（单向 / 双向 / 循环）
- 明确的**流类型**（见 Q1）
- 一组挂载的**穴位**

### 4.2 穴位（Acupoint）

> 待 Q3 决定后填充。

经络上的标准接入点。每个穴位是一个标准接口，提供：
- **观察**（observe）：log / trace / metric / dump
- **拦截**（intercept）：修改入参 / 出参
- **阻断**（block）：强制 deny / 超时 / abort
- **替换**（replace）：用 mock 替代实际组件
- **注入**（inject）：在响应里塞额外数据

### 4.3 气血（Qi / Flow）

> Q1 决定中。

经络里流动的东西。三种候选理解：

- (a) **统一流**：所有跨组件交互都是"气血"，一个通用类型
- (b) **多类分型**：按性质分（气 = 控制信号 / 血 = 数据载荷 / 津 = 状态/缓存）
- (c) **按子系统定**：每条经络只流一类东西，不强求统一

### 4.4 挂载（Mount）

> 待 Q4 决定后填充。

"组件挂载到穴位上"的语义。候选：
- (a) 挂载点：组件插到经络上的位置（像 USB 端口）
- (b) 刺激点：在经络上可以插入针灸针的位置（像遥测点）
- (c) 两者合一

### 4.5 针灸（Stimulation）

> 待 Q5 决定后填充。

v0.14 Hooks + v1.3 Plugin 的统一抽象。每次对穴位的"刺激"是一次观察 / 控制 / 替换动作。

---

## 5. 经络拓扑

> 待 Q2 决定后填充。

候选主线经络（待 Q2 确认数量）：

```
候选 12 条主线（按子系统划分）:
- tool jingluo      （工具调用：dispatch → permission → execute → result）
- llm jingluo       （LLM 交互：prompt → request → stream → response）
- lsp jingluo       （LSP server：spawn → init → request → response → diagnostic）
- bash jingluo      （命令执行：classify → permission → execute → output）
- memory jingluo    （记忆：load → inject → write → flush）
- context jingluo   （上下文：assemble → estimate → trim → cache）
- subagent jingluo  （子 agent：spawn → explore → summarize → return）
- skill jingluo     （技能：discover → activate → inject → unload）
- permission jingluo（权限：classify → check → decide → enforce）
- turn jingluo      （会话轮次：start → run → wait → complete/abort）
- file jingluo      （文件读写：read/edit/write → diff → fsync）
- web jingluo       （网络：search/fetch → parse → inject → redact）
```

候选奇经：
```
- meta jingluo     （所有经络的观察 / 控制通道——相当于"针灸台"）
- plugin jingluo   （外部扩展的统一入口）
```

---

## 6. 穴位规范

> 待 Q3 决定后填充。

每个穴位至少需要：
- **坐标**（经络 ID + 穴位在经络上的位置）
- **类型**（观察型 / 拦截型 / 阻断型 / 替换型 / 注入型，或组合）
- **接口契约**（observe / control / replace / inject 各自的签名）
- **元数据**：所属经络、流经数据类型、典型使用场景

### 6.1 与 v0.14 Hooks 的关系

> 待 Q5 决定后填充。

三种候选：

- (a) **穴位是 hook 的超集**：`hooks.json` 配置自动转穴位定义
- (b) **穴位是通道位置，hook 是挂在穴位上的具体逻辑**——两层
- (c) **重写 hooks**：搬进穴位机制，hooks.json 映射到穴位 + 刺激器

### 6.2 与 v1.3 Plugin 的关系

插件本质是"挂到某经络某穴位上的代码包"。Plugin System 不再是 v1.3 独立概念，而是经络模型的应用层——经络改造做完后 Plugin 自然落地。

---

## 7. 与现有子系统的关系

> 待 Q4 决定后填充。

哲学层（philosophy.md）已有的子系统：

| 子系统 | 当前归属 | 经络化后归属 |
|---|---|---|
| 脑（agent loop） | `src/agent/run-agent.ts` | 走 `agent-loop jingluo` 还是自己管内部交互？ |
| 记忆（memory） | `src/memory/` | 走 `memory jingluo` |
| 神经（signal） | AbortSignal 散在各处 | 是不是要并入某条经络？ |
| 内分泌（permission） | `src/permissions/` | 走 `permission jingluo` 还是作为"针灸"挂在穴位上？ |

候选：
- (a) **只有跨子系统的交互走经络**（子内部怎么实现不管）
- (b) **所有跨函数调用都走经络**（任何 A→B 强制走经络 + 穴位）
- (c) **关键交互走经络，内部直连**

---

## 8. 待回答问题（working zone）

> 本节是**开放讨论区**。每个问题列出候选答案 + 当前状态。我们边讨论边把答案固化进对应章节，第 8 节最终只剩"已决定"摘要。

### Q1：什么是"气血"——经络里流的是什么？

| 选项 | 含义 | 状态 |
|---|---|---|
| (a) | 统一流（一种通用类型 `Qi = { kind, payload, meta }`） | ⏳ 待选 |
| (b) | 多类分型（气/血/津对应控制信号/数据载荷/状态） | ⏳ 待选 |
| (c) | 按子系统定，每条经络只流一类 | ⏳ 待选 |

**倾向**：(b)，但要你拍。

---

### Q2：经络的拓扑——主线有几条？

候选 12 条主线 + 2 条奇经（见第 5 节）。

**待定**：精简到 8 条？还是 12 条全要？还是别的组合？

**倾向**：12 + 2。

---

### Q3：穴位是"挂载点"还是"刺激点"？

| 选项 | 含义 | 状态 |
|---|---|---|
| (a) | 挂载点（组件插到经络上的位置） | ⏳ 待选 |
| (b) | 刺激点（在经络上可以插入针灸针的位置） | ⏳ 待选 |
| (c) | 两者合一（一个穴位两种用法，看你怎么用） | ⏳ 待选 |

**倾向**：(c)，但要区分 data plane vs control plane。

---

### Q4：现有子系统内部交互是否走经络？

| 选项 | 含义 | 状态 |
|---|---|---|
| (a) | 只有跨子系统的交互走经络 | ⏳ 待选 |
| (b) | 所有跨函数调用都走经络 | ⏳ 待选 |
| (c) | 关键交互走经络，内部直连 | ⏳ 待选 |

**倾向**：(a)，与中医一致（经络管脏腑间联络，不管单脏腑内部）。但 (b) 调试体验最好。

---

### Q5：v0.14 Hooks / 跨切关注点怎么处理？

| 选项 | 含义 | 状态 |
|---|---|---|
| (a) | 穴位是 hook 的超集——hooks.json 自动转穴位定义 | ⏳ 待选 |
| (b) | 穴位是通道位置，hook 是挂在穴位上的具体逻辑——两层 | ⏳ 待选 |
| (c) | 重写 hooks，hooks.json 映射到穴位 + 刺激器 | ⏳ 待选 |

**倾向**：(a)，保留 hooks.json 做存量兼容。

---

### L 深度：引入到中医的哪一层？

| 选项 | 含义 | 工作量 |
|---|---|---|
| L0 | 只借命名（经络 + 穴位两个词） | 小 |
| L1 | 拓扑层（经络 + 穴位标准） | 中 |
| L2 | 气血分型（不同性质走不同经络） | 中大 |
| L3 | 脏腑层（子系统映射成五脏六腑） | 大 |
| L4 | 阴阳五行（系统间动态平衡关系） | 极大 |

**倾向**：L1 + L2 甜区。L0 太浅、L3 伤筋动骨、L4 是哲学层面不在 v1.3 解决。

---

## 9. 决策记录

> 决议固化在此。每次有 Q 答完，从第 8 节删除对应问题、在这里登记。

### 2026-08-22

- **命名约定**：选定 `Jingluo`（经络）等 TCM pinyin 作为经络 / 穴位代码命名（详见第 3 节）。
- **分支命名**：`v1.3/meridian-system` 重命名为 `v1.3/jingluo-system`。
- **文档命名**：`docs/meridian-system.md` 重命名为 `docs/jingluo-system.md`。

---

## 附录：参考

- [philosophy.md](philosophy.md) — 设计哲学与隐喻系统的源头
- [roadmap.md](roadmap.md) — v1.3 经络改造的里程碑归属
- [architecture.md](architecture.md) — 当前架构（改造前的现状）
- `docs/stages/v1.3-jingluo-system.md` — 实现规格（待 v1.3 启动时建）
