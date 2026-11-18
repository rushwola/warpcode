# Jingluo System（经络式 Harness 架构）

> 状态：**概念模型 v2 — v2.0 方向**。本文是 warpcode 从"VSCode 扩展为主的本地 agent"转向"web 界面为主、一切可运行时热插拔的 agent 平台"的架构起点。只定义词汇与命题，不规定最终接口与实现。所有后续 stage 文档、接口设计、代码重构，都必须使用这里定义的术语。
>
> v2.0 的两个根本决定（已拍板）：
> 1. **运行时热插拔（dsh 级）**：内核之外的一切——中脉六段、turn 循环、经、脉、脏腑——都是可在进程运行中 mount/unmount 的插件，改动立即生效，无需重启。
> 2. **自研最小内核**：不 vendor Cordis，在仓库内从零实现一个极小的插件运行时（参考 Cordis/dsh 的 API 设计，但自行实现以完成学习目标）。

## 0. 缘起

我看到开源项目 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`temp/deepseek-harness`）"一切皆插件"的思想：它把 harness 的核心从 runtime 下层的一堆组件，进一步收缩到 [Cordis](https://github.com/cordiverse/cordis) 这样一个元插件框架里——所有组件（模型适配、工具注册、session log、甚至 agent loop 本身）都是可在运行时装卸的插件，通过配置/补丁替换，定位问题不再有黑盒。

warpcode 本来就以类人哲学为设计骨架。看到 Cordis，我想到人体、道家的精气神、中医。用"经络 + 穴道"和"精气神"去类比这类元框架，我的关注点从"runtime 运行时组件"转移到了"经络系统"。

**总体趋势：核心关注点越来越少。**

```
v0.10 以前：核心 = 内核里的一堆模块（agent / tools / llm / ...）
v0.11.5：  核心 = src/runtime/ 这一层契约
v1.x：     核心 = 经络（中脉）——一个组合底座
v2.0：     核心 = 内核（极小插件运行时）；六段/经/脉/脏腑全是插件
```

与此同时产品形态转变：v2.0 以 **web 界面为主**（本地 server + 浏览器客户端，类似 dsh 的 web 形态），VSCode 扩展降级为可选入口。形态变化与内核插件化是两个独立决定，但共同构成 v2.0 方向。

dsh 把"装"（Cordis service/effect 容器）和"跑"（agent-loop 硬编码 turn 循环 + waterfall 穴道）分成两层。warpcode 的中脉模型用同一套经络隐喻把两层统一进一个内核：经络派发是"跑"的机制，让气沿段与穴道流动；服务注册表 + effect 作用域是"装"的机制，让脏腑、段、针都能作为插件挂上去。六段是跑在内核上的第一组默认装配，而不是内核本身。

## 1. 哲学模型

一个 agent 的哲学模型：

> **精神世界（念头）与物理世界的双向反馈驱动。**

用道家精气神刻画一个 agent 的行为模式：

1. **神动**：念头产生（心火自发，或外界刺激）；
2. **气行**：气——能量与信息——生发流转；
3. **精应**：气驱动精，在物理世界产生作用；
4. **反馈**：物理世界的结果沿经络回传，反过来影响神，催生下一步。

> 例：男子看到美女 → 情欲念头（神动）→ 气血下流（气行）→ 下体充血（精应）。反过来身体状态（精）也影响情绪念头（神）。

warpcode 现有代码里，这种"念头 ↔ 物理世界"的双向驱动是**散落**在各组件中的：模型调用在 `agent/`，工具执行在 `tools/`，上下文裁剪在 `working-memory/`，权限拦截在 `permissions/`。v2.0 要把这个核心模型**集中抽象**为：

> **经络 + 穴道 + 精气神。**

### 1.1 最小模式单元：神气相合

人体的最小模式单元 = **神气相合** = 一次"精神世界 + 物理世界"的完整往返。名字本身点出关键：**神与气**相合——气是往返中始终在场的载体，神与精都通过气才能相互作用。

工程上，一次神气相合 = 一个 **step**，气贯穿全程：

1. **神注入气**：模型推理（神）产出决策，作为消息写入气；
2. **气下行御精**：气沿经络流到"行"段，驱动工具作用于物理世界（精）；
3. **精化气回灌**：工具结果（tool_result）进入气，成为气的新内容；
4. **气上行养神**：载着结果的气回到"谋"段，成为下一次推理的输入。

**神与精不直接对话——神动气、气御精、精化气、气养神。** 一个 **turn** = 零个或多个神气相合串成的闭环（直到神不再召唤工具）。

人体有正经、奇经八脉，但有一个核心：**中脉**。首要的事是定认出中脉——它定义气如何在神与精之间流动，即最小的神气相合模式。**关键是神气相合的模式，关键是中脉；而气是中脉里流动的唯一主体。**

## 2. 核心命题

> **一个极小、固定、不可插拔的内核（经络运行时）是唯一基座；内核之外的一切——包括中脉六段、turn 循环本身、经、脉、脏腑——都是可在运行时 mount/unmount 的插件。**

这个命题的激进之处：**内核连"中脉有几段、turn 是什么"都不知道。** 内核只提供"定义一条经络并让气在上面跑"的通用机制；中脉六段是 base 插件用这套机制 `defineMeridian('central', [入,裁,谋,行,复,合])` 定义出来的，多 step 的 turn 循环也是一个驱动插件决定的。这与 dsh 完全对齐——Cordis 不知道什么是 turn，turn 流程全在 `core/agent-loop` 插件里。

- **可观察**：挂载在下行时读气、上行时读 `next()` 返回，天然 before/after；
- **可干预**：不调 `next()` 即短路/拒绝，改写气再 `next()` 即改写决策；
- **可插拔**：换 LLM = 换脏腑；加记忆 = mount 记忆插件；换工具后端 = 替换"行"段；连"一个 turn 怎么算结束"都能换 = 换驱动插件。

内核代码量目标是**几百行级**：一个服务注册表 + 一个洋葱式经络派发引擎（含事件投影）+ effect 作用域；Qi 是类型而非代码。它是 warpcode 自己的"Cordis"，但只实现需要的子集（§4.5）。

## 3. 一图总览

在进入内核与术语细节前，先用一张图和一个剧本建立整体心智模型。

### 3.1 分层架构

```
┌──────────────────────────────────────────────────────────────────┐
│  交互入口（web 客户端 / VSCode 扩展 / CLI）                       │
│  只做两件事：注入用户输入、订阅事件投影来渲染；不进入中脉         │
└───────────────┬───────────────────────────────▲──────────────────┘
                │ 命令 / 输入 / 中断            │ 事件投影（emit）
                ▼                               │
╔══════════════════════════════════════════════════════════════════╗
║                         内核（经络运行时）                       ║
║  唯一不可插拔的基底。原语（3+1+1+1）：                           ║
║   service 注册表 · defineMeridian/segment/on（流图）             ║
║   emit/subscribe（事件）· createPlugin+effect 作用域（生命周期） ║
║   Qi（数据契约）· runMeridian（执行器，只跑一遍）                ║
║  ── 框内除上述原语外，中脉/经/脉/脏腑/驱动全是 mount 的插件 ──   ║
║                                                                  ║
║  ┌────────────────────────────────────────────────────────────┐ ║
║  │ 中脉（base 装配；六段本身可换）                            │ ║
║  │  入 → 裁 → 谋(神) → 行(精) → 复 → 合                       │ ║
║  │     ●      ●      ●     ●     ●    ← 穴道                 │ ║
║  │    ╱╲    ╱╲    ╱╲   ╱╲   ╱╲      ← 经的挂载（针）        │ ║
║  │  记忆 todo 权限 日志 guard 诊断 审计 脱敏 ...（横切经）     │ ║
║  │                             │                              │ ║
║  │                             ▼ 气流入"行"段时               │ ║
║  │                ┌─────────────────────────┐                 │ ║
║  │                │ 工具脉（替换"行"段）    │ ← 脉：子程序   │ ║
║  │                │ 认领→preTool→执行→post │                 │ ║
║  │                │ →折回  （自有穴道）     │                 │ ║
║  │                └────────────┬────────────┘                 │ ║
║  │ 合：turn 收尾；再跑一轮与否（有无未了 tool_use）由驱动决定  │ ║
║  └─────────────────────────────┼──────────────────────────────┘ ║
║                                │ qi.zang.xxx 引用（不持有）     ║
║  ┌─────────────────────────────┴──────────────────────────────┐ ║
║  │ 脏腑（挂在 service 注册表上的插件，可热替换、turn 安全）   │ ║
║  │ 注册表本身是内核原语；下列是 mount 上去的具体脏腑：        │ ║
║  │ llm · sessions · workspace · shell · fileIndex · lsp      │ ║
║  │ credentials · config · 观控 · 日志 ...                     │ ║
║  └────────────────────────────────────────────────────────────┘ ║
╚══════════════════════════════════════════════════════════════════╝
```

要点：最外层双线框是**内核**——唯一不可插拔的基底，只提供原语（流图派发、service 注册表、事件总线、effect 作用域、runMeridian）；框内中脉、经、脉、脏腑、驱动全是 mount 上去的插件。中脉是唯一水平主干，经的挂载横扎在它（和工具脉）的穴道上；脉垂直替换一整段；脏腑独立存在，被气通过 `qi.zang` 引用，不挂在穴道上、不沿经络流动；入口在最上方、在内核之外，只注入输入、订阅投影。

### 3.2 一次 turn 的协作剧本

穴道名为示意（最终清单见 §6、§14）：

```
[入口] 用户消息到达，驱动插件启动一个 turn，造 Qi（messages=[user], abort）
  │
  ▼
① 入段：认领输入
② 裁段穴道：记忆经注入记忆、todo 经注入任务、活动上下文注入、上下文裁剪（wrap）
  │
  ▼
③ 谋段（神）：读 qi.messages，调 qi.zang.llm.streamChat()，
             流式产出 assistant message 并解析为 qi.decision（向入口投影 textDelta）
   after:mou 穴道：guard/输出校验/参数校验可 short-circuit 或改写决策
  │
  ▼
④ 行段被工具脉替换。对每个 toolCall：
     before:guardedExecute 穴道：权限经（PermissionGate）、bash-risk、reference 写保护
     执行：工具脏腑经 qi.zang 调 workspace/shell/fileIndex 做功（精）
     after:guardedExecute 穴道：脱敏、审计落盘、frecency
     结果写入 qi.results，折回中脉
  │
  ▼
⑤ 复段：results 作为 tool_result 并入 qi.messages，经 qi.zang.sessions 落盘
  │
  ▼
⑥ 合段：本次 step 收尾（置状态/结算 usage/投影 turnComplete/after:he）
   驱动插件据 qi.decision 判断：还有未了 tool_use → 回 ② 进入下一次神气相合；无 → 关 turn
```

注意：每一步操作的都是同一个 Qi，没有 Shen/Jing 对象在函数间传来传去；所有横切能力都是穴道挂载，没有一个写死在段代码里；所有做功都经脏腑引用，换脏腑实现中脉和经的代码一行不改。

## 4. 内核

内核是"经络运行时"（meridian runtime），本身不含任何业务。API 闭合——插件影响系统的方式只有下列调用，没有别的入口（§4.4）。这些能力不是一组并列原语，而是分四层的 **3 + 1 + 1 + 1**：三个注册动词、一个生命周期容器、一个数据契约、一个执行器。

### 4.1 原语分层

**① 三个注册动词——能往系统里注册什么**

| 动词 | 注册出什么 | 说明 |
|---|---|---|
| `service` | 脏腑 | 按 key 注册/查找长寿命能力，支持依赖声明、singleton、mount/start/dispose 生命周期；`qi.zang.xxx` 背后是它 |
| `defineMeridian` + `segment` + `on` | 一张可执行流图 | `defineMeridian(name, slots)` **声明拓扑骨架**（有序槽位链 + 槽位前后自动派生穴道；内核不懂六段，只懂"一条有名有槽位的经络"）；`segment`/`replaceSegment` 给槽位绑定段体并可运行时热替换；`on` 在穴道叠 observe/wrap/short-circuit/insert 四种语义的针；`replaceSegment` 可把某段委托给另一条脉（连出嵌套边）。三者合起来**装配出一张可执行流图**，`runMeridian` 是它的解释器——分工即"定义拓扑 → 装配行为 → 执行"。这张图是受限结构（线性主干 + 穴道拦截器栈 + 一层嵌套，无任意跳转/回边/多级嵌套），插件 mount/unmount 动态增删节点，每次执行按当前装配遍历（turn 安全靠 §8.2 快照）。`segment` 与 `on` 分开是因为所有权不同：一个槽位的段体只有一个主体（整段替换、外围针保留），针则可多根叠加 |
| `emit` + `subscribe` | 事件投影 | 向订阅者（交互入口 web/VSCode/CLI，及调试客户端）广播状态，fire-and-forget，不回流、不改气、不影响 turn 成败 |

> **系统里有两张图，不要混为一谈：**
>
> 1. **流图（气怎么走）**——由 `defineMeridian`/`segment`/`on`/`replaceSegment` 建。节点是段和针（+ 被委托的脉），边是气的流向，`runMeridian` 遍历它。
> 2. **脏腑依赖图（脏怎么互相引用、装卸顺序）**——由 `service({inject})` 建。节点是脏腑，边是"谁注入谁"，服务注册表按它解析构造/销毁顺序。
>
> **脏腑不是流图的节点，而是流图节点在执行时经 `qi.zang` 调用的能力。** 判据很简单：气流不流经它。气穿过段和针（进、出），但不"穿过"脏腑——段执行时调一下 `qi.zang.llm.streamChat()`、`qi.zang.shell.exec()`，拿结果继续流。类比 Koa：段/针是中间件链上的函数（请求穿过它们），脏腑是函数内部 use 的服务对象。这正是 §5.5"脏腑不挂在穴道下、不沿经络流动"那条铁律的图论表述——脏腑是第二张图的节点，不是第一张的。

**② 一个生命周期——注册如何一起装卸**

`createPlugin(name, setup)` 把一次 setup 里的所有 `service`/`segment`/`on`/`emit` 注册归入同一个 **effect 作用域**：mount 同生，unmount 全部逆序撤销。作用域不是又一种可注册物，而是兜住所有注册、使其可逆的容器。

**③ 一个数据契约——什么在流**

**Qi**：气的类型，是内核里唯一在经络中流动的数据形状（messages、turn、step、`zang` 定位器、decision/results，见 §4.2）。它不是注册进去的机制，而是机制作用的对象、贯穿所有段与针的那个"一"。

**④ 一个执行器——怎么跑**

`runMeridian(name, qi)`：用洋葱模型让气沿**当前装配**（槽位段体 + 穴道上的针组合）跑一遍。它只跑一遍；"一个 turn 跑几遍、何时结束"由驱动插件反复调用它决定，不属于内核。abort 信号通过 Qi 穿透到所有正在执行的段与针（协作式取消）。

> `on(observe)` 与 `subscribe` 都会"看一眼"，边界必须守住：observe 在**流内**，被 await、能阻塞或中断 turn、读到该穴道精确的 qi；subscribe 在**流外**，是 fire-and-forget 的投影，绝不能改气或影响 turn 成败。审计落盘（失败应中断 turn）用 observe，UI 增量渲染/打点用 event。

### 4.2 API 形状（概念示意，非最终签名）

```ts
// —— 气：唯一流动的数据契约 ——
interface Qi {
  messages: LlmMessage[];
  turn: { id: string; state: TurnState; abort: AbortSignal };
  step: { index: number };
  zang: ServiceLocator;                 // qi.zang.llm / qi.zang.memory
  decision?: AssistantDecision;         // 谋段写入（神的产物）
  results?: ToolResult[];               // 行段/工具脉写入（精的产物）
}

// —— 脏腑：服务注册 ——
ctx.service<T>(key, factory: (c) => T | Promise<T>, opts?: {
  inject?: string[];                    // 依赖的其他脏腑 key
  lifecycle?: { mount?; start?; dispose? };
}): void;                               // 取用：qi.zang[key]，单例，按依赖图构造

// —— 经络：定义 / 填段 / 运行 ——
ctx.defineMeridian(name: string, slots: string[]): void;
//   自动派生穴道：before:<slot> / after:<slot>，以及 before:meridian / after:meridian
ctx.segment(meridian, slot, impl: (qi: Qi) => Promise<void>): Disposer;
ctx.replaceSegment(meridian, slot, impl): Disposer;       // turn 安全热替换
ctx.runMeridian(meridian, qi: Qi): Promise<void>;         // 洋葱模型，只跑一遍

// —— 针：穴道挂载 ——
type Handler = (qi: Qi, next: () => Promise<void>) => Promise<void>;
ctx.on(meridian, point: string, opts: {
  kind: 'observe' | 'wrap' | 'short-circuit' | 'insert';
}, handler: Handler): Disposer;

// —— 事件投影（不回流、不影响气）——
ctx.emit<T>(event, payload: T): void;
ctx.subscribe<T>(event, handler): Disposer;

// —— 插件：打包 + 可逆装载 ——
const plugin = kernel.createPlugin('memory', (ctx) => {
  ctx.service('memory', ...);
  ctx.on('central', 'before:ru', { kind: 'insert' }, ...);
});
kernel.mount(plugin);      // 生效
kernel.unmount(plugin);    // 作用域内所有注册逆序撤销
```

穴道四种语义（`kind`）：**observe** 下行/上行各看一眼不改流；**wrap** 改气后 `next()` 或包裹其结果；**short-circuit** 不调 `next()` 直接折回（拒绝/拦截）；**insert** 注入新内容。observe/short-circuit 本质是 wrap 的特例，区分四类只为让挂载意图自解释。

### 4.3 三个示例

**记忆经 = 一个插件，造脏 + 扎两根针：**

```ts
kernel.createPlugin('memory', (ctx) => {
  ctx.service('memory', (c) => createEpisodicMemory(c.config.memoryPath), { inject: ['config'] });

  ctx.on('central', 'before:ru', { kind: 'insert' }, async (qi, next) => {
    const memories = await qi.zang.memory.loadRelevant(qi.messages);
    qi.messages.push(systemMessage(memories));
    await next();
  });
  ctx.on('central', 'after:fu', { kind: 'observe' }, async (qi) => {
    if (shouldWriteMemory(qi)) qi.zang.memory.propose(extractFact(qi));
  });
});
```

经不是新原语，它就是 `createPlugin`：一个 setup 里 `service` + `on` 的组合被 effect 作用域兜住、同生共死。脏注册进内核全局服务表（单例），经引用它但不拥有它（§5.5）。

**工具脉 = 定义子经络并替换中脉"行"槽：**

```ts
kernel.createPlugin('tool-meridian', (ctx) => {
  ctx.defineMeridian('tool', ['claim', 'guardedExecute', 'record']);
  ctx.segment('tool', 'claim', async (qi) => { /* 按 name 路由 */ });
  ctx.segment('tool', 'guardedExecute', async (qi) => { /* preTool 穴道环绕执行 */ });
  ctx.segment('tool', 'record', async (qi) => { /* 落盘、frecency */ });

  // 用"去跑工具脉"替换中脉"行"槽——经络嵌套的全部机制
  ctx.replaceSegment('central', 'xing', async (qi) => {
    for (const call of qi.decision.toolCalls) {
      await ctx.runMeridian('tool', { ...qi, currentToolCall: call });
    }
  });
  ctx.on('tool', 'before:guardedExecute', { kind: 'short-circuit' }, permissionGate);
});
```

**驱动插件 = 让内核"会跑 turn"：**

```ts
kernel.createPlugin('react-driver', (ctx) => {
  // 入口通过某个脏腑/事件把用户输入交进来；驱动反复跑中脉直到没有未了 tool_use
  ctx.service('turnRunner', () => ({
    async runTurn(qi: Qi) {
      let step = 0;
      while (true) {
        qi.step.index = step++;
        await ctx.runMeridian('central', qi);
        if (!qi.decision?.toolCalls?.length) break;   // 合：收 turn
        if (qi.turn.abort.aborted) break;
      }
    },
  }));
});
```

turn 循环是可替换插件——换成"只跑一遍就停"的一步式 runner 也完全合法。

### 4.4 闭合性：为什么塞不进"别的东西"

- 插件唯一把手是 `ctx`，其上只有 §4.1 列出的注册动词加只读设施（config/logger）。没有"注册未知类型构件"的额外方法，TypeScript 类型层即禁止。
- 一切注册都进 effect 作用域，`unmount` 逆序撤销，插件无法泄漏内核追踪不到的注册。
- Qi 是经络里唯一流动的东西，段和针的签名都是 `(qi, next?)`，没有第二个上下文通道夹带内核不认识的数据流。
- 新概念一律长成脏腑，不长成新原语：要加"定时任务/向量检索/沙箱"，写插件 `ctx.service('jobs', ...)`，经 TS declaration merging，`qi.zang.jobs` 自动有类型。**原语闭合，脏腑开放。**

闭合性保证的是**结构完整**（只能用经络构件组合系统），不保证插件"无恶意"。文件/网络等真实副作用由工具脉做功，放行/拒绝是一条权限经在 `before:guardedExecute` short-circuit 的职责——那是能力/权限分层，不是内核组合层该管的。

### 4.5 自研边界

**要**：服务注册表、依赖解析、effect 作用域、穴道派发（四种语义）、turn 安全热替换、abort 穿透。
**不要**（除非真实痛点出现）：Cordis 的 yaml loader、配置 patch 分层、profile/bundle 体系、远程插件加载、插件签名市场等平台级能力。

## 5. 概念构件

本节是术语表。API 与机制以 §4 为准，这里只给定义与关系。

### 5.1 精气神

- **神（Shen）**：决策/念头的**产生相**，即中脉"谋"段的 LLM 推理。
- **精（Jing）**：物理世界的**作用相**，即"行"段（工具脉）对 workspace/shell/network 的真实作用。
- **气（Qi）**：经络中**流动的上下文**，是精气神三者里唯一的数据结构，也是经络/穴道里唯一流动的对象。

神与精不是数据结构，而是气经过中脉两个特殊段时呈现的"相"：气在谋段呈神相（读 messages、调 LLM、把决策写入 `qi.decision`），在行段呈精相（读 tool calls、做功、把结果写入 `qi.results`）。同一条河流经发电站呈"电能相"、经农田呈"灌溉相"，始终是那河水，内容被加工而已。因此穴道上只看得到气，没有 `shen`/`jing` 参数；神精只能通过气通信，产物强制落气（进而落 session log，支撑 §12.6 回放不变量）。工具脉内部可有收窄的子气（`ToolQi extends Qi`），但它仍是气，不是"一个精"。

### 5.2 经络、穴道、段

- **经络（Meridian）**：一条有名字、有序、可组合的流水线，由一串段槽位和槽位间的穴道组成。
- **穴道（Acupoint）**：经络上的命名挂载点，自己没有行为，挂载（针）挂上去才产生行为。穴道是开放集合——`defineMeridian` 给出槽位即自动派生穴道，加穴道无需改注册中心。
- **段（Segment）**：某个槽位的实现。一个段可以是简单处理，也可以是"去跑另一条经络"（嵌套）。

### 5.3 中脉、经、脉

经络有三种角色：

| 角色 | 是什么 | 有没有自己的流 | 工程类比 | 例子 |
|---|---|---|---|---|
| **中脉** | 定义 turn 的主经络，即六段 | 有，主干 | 主 pipeline | 入→裁→谋→行→复→合 |
| **经**（横切经） | 跨多个穴道的一组挂载，打包成一个功能 | **没有**，寄生在中脉/脉的流上 | AOP **切面** | 记忆经、todo 经、权限经、诊断经 |
| **脉** | 替换中脉某段的独立小路，有自己的段和穴道 | 有，嵌套流 | **子程序**（但自有穴道、可整段替换） | 工具脉（替换"行"段，§7） |

判断经还是脉只看一条：**气有没有一段时间走进它自己的路、按它定义的顺序走一串步骤再出来。** 经不进主流，只在路过的穴道扎针——把记忆经整个拿掉，中脉一行不改照常流。脉替换一整段，气流进去、走完、折回。中脉和脉在内核里是同一种东西（都是 `defineMeridian` 的产物），区别只是角色。

> **插件是唯一可 mount/unmount 的装载单位，中脉/经/脉/脏腑是插件扮演的角色，不是四种可安装物。** 一个 `createPlugin` 的 setup 里可以调用任意原语组合；按它主要贡献什么、是否引入自己的流，我们贴角色标签：
>
> | 角色 | setup 里主要调用 | 引入自己的有序流？ |
> |---|---|---|
> | 脏腑插件 | `service` | — |
> | 经 | `on`（+ 可选 `service`） | 否，只在别人穴道扎针 |
> | 脉 | `defineMeridian` + `segment` + `replaceSegment`（+ 可附带 `service`/`on`） | 是 |
> | 中脉 | 定义 `central` 那条 | 是（主干） |
>
> 角色不互斥。一个现实的"工具插件包"会同时 `service('tools', …)` 造脏腑、`defineMeridian('tool', …)` 定义脉、`replaceSegment('central','xing', …)` 接入行段、再 `on('tool', …)` 挂默认针——它横跨脏+脉，叫"工具脉"只因那条脉是最显著的贡献。
>
> 因此脉和经一样能引用气、穴道、脏：脉的段实现签名是 `(qi) => Promise<void>`，气流入、段内经 `qi.zang.xxx` 调脏腑；`defineMeridian` 自动派生脉自己的穴道，供别的经（如权限经）挂载；脉的 setup 里也能 `service` 造脏。卸载该插件时，它定义的脉、替换的段、注册的脏、挂的针经 effect 作用域一并逆序撤销。

### 5.4 脏腑（Zangfu）

长寿命、跨 turn、被气引用的能力：LLM client、session log、workspace、shell、file index、LSP、credentials、config 等。它们作为服务注册在内核的服务注册表里（§8），可运行时热替换、单个 turn 期间稳定。气通过 `qi.zang.xxx` 引用它们。

> 其中**带 schema、能被模型点名调用的脏腑就是工具**（见 §7.1）——read_file、bash 这类。"是工具"是脏腑的一种角色，不是新原语。

### 5.5 体、路、口、针：四者关系

这是最容易混的一处，一次定清：

- **脏腑是"体"**：有状态的能力实体，注册在服务注册表；
- **经络是"路"**：气流动的路径，只定义顺序，不存东西；
- **穴道是"口"**：路上的命名位置，自己无行为；
- **气是"流"**：携带 messages、状态、`zang` 引用在路中流；
- **挂载是"针"**：真正有行为的函数，挂在口上，读写气、经 `qi.zang` 调脏腑。

> 针以"外物"取名，但每根针都有主人：它由注册它的插件所有——扮演"经"角色的插件，其本体就是一束针的打包（§5.3，记忆经 = 在 `before:ru`、`after:fu` 各扎一针）——随 effect 作用域同生共死。"外"是相对于中脉的流而言：针是扎在穴道上、**介入流的刺激**，不是流自身的一部分，并非无主漂零之物。base 装配是先天人体，feature 经是后天施治：mount 即扎针，unmount 即起针，即刻可逆、不动手术——这也是"针"比"脏腑"更贴热插拔的地方（脏腑反而不能中途换）。

三条铁律：

1. **脏腑不挂在穴道下**。穴道下挂的是挂载（行为），脏腑注册在服务表里被气引用；一个脏腑可被多处引用，不归任何穴道所有。
2. **挂载只通过气接触脏腑**（读 `qi.zang.xxx`），不直接 import。这让挂载可组合、可注销，也让脏腑热替换对挂载透明。
3. **脏腑不依赖经络**。LLM client 不知道中脉存在；中脉只经 `qi.zang.xxx` 拿东西，不关心背后是 OpenAI 还是本地模型。

一个功能常由两部分构成（如记忆）：**一个脏腑**（memory store，体）+ **一条经**（在穴道挂的几根针，用）。经引用脏腑但不拥有它——类比心经联络心，但心不长在穴位上。

### 5.6 三条边界判据

在逐词定义之后，有三条边界最容易混，单独定清。

**（一）什么逻辑该造脏，什么留在段/针里。** 流动拓扑（段、针、脉）只定气"怎么流"，真正做功、持态的是脏腑（详见 §4.1 两张图、§5.5 铁律）。但不是"所有逻辑都得进脏腑"：**纯气的变换——无状态、只读写气、不触达外部、不跨 turn 持态——直接写在段实现或针里即可，不必造脏。** 一个能力该是脏，当且仅当它占任一条：

1. **持状态**：跨 turn 存活（LLM client、session log、memory store、file index）；
2. **触达外部 / 有副作用**：调模型 API、读写文件、跑 shell、联网。

裁剪消息、格式化、按 tool_calls 路由分支这类无状态变换留在段/针里；推理、读写文件、存取记忆则必须经脏腑。

**（二）穴道只由经络（中脉或脉）产生，经产生不了穴道。** 中脉和脉都是 `defineMeridian` 的产物，因此都有自己的穴道；经没有自己的段和流，只能用 `on()` 在**别人已有的穴道**上扎针（§5.2）。这是经与脉的又一条分界线：经是切面，只"用"穴道；脉是子程序，"造"自己的穴道供别的经来扎。（插件一旦调 `defineMeridian`，在那一点上扮演的就是脉而非纯经——角色不互斥，但"造穴道"只属于"定义了一条经络"。）

**（三）特性数据往哪放——Qi 字段不随特性膨胀。** 核心 Qi 冻结在 §4.2 的六个字段（messages / turn / step / zang / decision / results）；特性再多，也不许往核心类型上堆字段。特性数据只有三个正规出口：

1. **内容走 messages**：记忆、todo、活动上下文、工具目录、诊断等一切模型可见的注入，一律是 insert 针往 `qi.messages` push 消息——这也是红线 6 的强制：内容进消息才能落 session log、才可回放；
2. **状态与副作用走 zang**：跨 turn 持态、触达外部的能力必须是脏腑（判据一）；针需要的 **per-turn 临时状态**也不进 Qi——脏腑跨 turn 存活，内部以 `Map<turnId, state>` 存取，`before:meridian` 建、`after:he` 清，turn 结束随气废弃的只有引用；
3. **特性私有的流控数据走子气 / 命名空间**：只在脉内可见的收窄为子气（`ToolQi extends Qi`，§5.1）；确需跨段携带的特性字段挂命名空间（如 `qi.todo?`，类型由特性包经 declaration merging 声明，核心类型零特性字段）。

字段与脏腑 key 一样**有属主**：命名空间字段只由声明它的插件读写；针与针之间不许经自定义字段私相授受——要传内容走 messages（有序、可见、可回放），要传状态走 zang。这是红线 2"原语闭合、脏腑开放"在数据层的延伸：**核心字段闭合，命名空间开放。**

## 6. 中脉的结构

中脉是 turn 的主经络。六段是 **base 装配的概念锚定**（段数和边界在 stage 文档可调整）：

```
入（claim）→ 裁（裁剪/注入）→ 谋（LLM，神）
→ 行（工具，精，本身是脉）→ 复（回灌落盘）→ 合（继续 or 关 turn）
```

| 段 | 字义 | 做什么 | 相 | 气的变化 |
|---|---|---|---|---|
| **入** | 受纳 | 认领 turn 输入（用户消息、中断重发、注入上下文） | 气机启动 | 触发源 → 初始 messages |
| **裁** | 裁度 | 上下文裁剪、todo/记忆/活动上下文/工具目录等动态注入 | 气机调畅 | 原始 messages → 待发 messages |
| **谋** | 谋虑 | LLM 推理，并把流式响应累积、解析为决策（文本/tool_calls）写入气 | **神**（产物即化入气） | messages → `qi.decision` |
| **行** | 施行 | 执行工具（本身是工具脉，§7） | **精** | tool calls → tool results |
| **复** | 反复 | 把 tool_result 并入 `qi.messages`、经 sessions 落盘 | 精→气转折 | results → 追加结果的 messages |
| **合** | 合机 | turn 收尾：置 `turn.state`、结算 usage、`emit turnComplete`、`after:he` 观察点 | 气机收合 | 本次 step 结束；是否再来一轮由驱动插件判断 |

> 早期模型曾有第七段"断（解析决策）"，后砍掉：把 LLM 响应解析成决策本就是谋段调用的一部分；输出校验/guard 是 `after:mou` 上的一根针（横切，不该占段）；"有工具就执行、没有就结束"的路由归合段。一个没有默认段体、只剩穴道的位置不该叫段。

单字古文命名让段有身份、好引用（"在谋段之前"比"在模型调用前"准）。

关键穴道（示意，非最终清单；API 形态为 `before:<段>`/`after:<段>`）：

- `before:ru` / `before:cai`：记忆、todo、活动上下文、工具目录在这里 insert 注入气；
- `before:mou`：wrap 改写待发 messages（取代现状散在 `assembler.ts` 的拼装）；
- `after:mou`：guard、内容安全、输出/参数校验可 short-circuit 或改写决策；
- 工具脉的 `before:guardedExecute`：**PermissionGate、bash-risk、reference 写保护在此 short-circuit**；
- `after:guardedExecute`：脱敏、截断、审计、frecency；
- `after:he`：turn 即将关闭的最后观察点。

现有 [src/hooks/](src/hooks/) 的 8 类事件被中脉自然吸收：observing 类成为 observe 挂载，rejecting 能力（现缺失）成为 wrap/short-circuit 挂载。**hooks 不再是并列模块，而是中脉挂载机制本身。**

## 7. 经络嵌套：工具是脉

"行"段不是黑盒函数，它本身是一条脉——**工具脉**。对每个 tool call：

```
认领工具（按 name 从工具注册表取工具脏腑）
  → before:guardedExecute（权限、bash-risk、参数校验、abort）
  → 调工具脏腑 execute（该工具自身的精应）
  → after:guardedExecute（脱敏、截断、审计、frecency）
  → 折回（tool_result 汇入气，上行）
```

### 7.1 工具是什么：一个带 schema 的脏腑

read_file、write_file、edit_file、bash、grep、list_files 这些具体工具，在概念模型里**就是脏腑**——它们是长寿命、跨 turn、经 `qi.zang` 引用、可热替换的能力实体，和 LLM client、config 是同一种原语。"是工具"只是脏腑的一种**角色**：它额外带一个模型可见的 schema（名字 + 描述 + 参数 JSON Schema）和一个 `execute` 方法。不为此新增原语——**原语闭合，脏腑开放**。

工具这一层因此拆成三个部件，不要混为一谈：

| 部件 | 构件类型 | 职责 |
|---|---|---|
| **工具脉** | 脉（替换"行"段） | 对所有工具一视同仁的通用流水线：认领→before:guardedExecute→execute→after→折回；它不知道有哪些工具 |
| **工具注册表** | 脏腑 | 按 name 收录工具脏腑、枚举其 schema；工具插件包在裁段穴道（`before:cai`）挂一根 insert 针读它，把目录注入气，谋段的神据此产出 tool_calls |
| **具体工具** | 脏腑 | read_file/bash/…，实现 `schema` + `execute(qi, args)`；`execute` 内经 `qi.zang` 调 workspace/shell/fileIndex 等内部脏腑做功（精应），不自己持有这些能力 |

完整链路：

1. 工具插件包在 `before:cai` 穴道挂一根 insert 针，读 `qi.zang.tools.schemas()` 把可用工具目录作为消息注入气——这部分模型可见，故必须落 session log（§12.6）；裁段实现本身只负责裁剪，不认识工具；
2. 谋段（神）：推理，产出带 tool name + args 的 assistant message，写入 `qi.decision`；
3. 行段（工具脉）：按 name 从工具注册表取工具脏腑；
4. 权限经在 `before:guardedExecute` 对 args 做 short-circuit（PermissionGate / bash-risk / reference 写保护，与今天一致）；
5. 工具脏腑 `execute(qi, args)` 真正做功，返回 tool result，写入 `qi.results`；
6. after 经脱敏/审计/frecency，结果折回中脉复段。

两个推论：

- **复杂工具可以内部是脉**：一个工具的 `execute` 完全能 `runMeridian(...)` 走自己的小路、挂自己的经，工具脉不关心——它只认 `execute` 契约。
- **MCP 外部工具天然落位**：一个 MCP 连接器脏腑连上外部 server，把每个外部能力登记成工具脏腑；模型在气里看到的 schema 与内置工具无差别，工具脉也无差别认领。MCP 不是新概念，是"工具脏腑的来源之一"。

### 7.2 为什么工具执行要自成一条脉

而不只是中脉上的一个普通段/一根针：

- 工具执行有自己的挂载点（权限在执行前、审计在执行后），这些是工具的家务事，不该污染中脉穴道；
- 工具后端要能整体替换（本地执行 → 远程 sandbox），脉是整段替换单元；
- 子 agent（`run_subagent`）就是"行"段里一个会在 `execute` 内再次 `runMeridian('central', ...)` 的工具脏腑——中脉递归，不需要特殊机制。

**嵌套深度暂定两级**：中脉 + 工具脉。子 agent 内部的中脉是新的中脉实例（递归），不算第三级语法嵌套。

## 8. 脏腑：内核的服务注册表

脏腑对应内核三个注册动词里的 `service`（§4.1），本节补完它的职责与策略。

### 8.1 职责

- **注册/注销**：插件 mount 时把脏腑注册到稳定 key，unmount 时注销；
- **按 key 查找**：`qi.zang.llm` 背后是注册表查找，非裸属性；
- **依赖声明**：脏腑声明依赖其他脏腑，内核按依赖图决定 mount 顺序、dispose 逆序（含循环依赖检测）；
- **生命周期**：可选 `mount/start/dispose`；
- **singleton**：每个 key 任一时刻只有一个活跃实现，替换 = 先 dispose 旧的再 mount 新的；
- **作用域绑定**：脏腑注册归入插件 effect 作用域，插件 unmount 时自动 dispose。

### 8.2 热替换与 turn 安全

脏腑可运行时替换，但**不能在 turn 跑到一半时把它脚下的脏腑抽掉**：

- turn 开始时对其将引用的脏腑做**装配快照**（或引用计数 + 延迟 dispose），turn 运行期间持启动时那版实现；
- 运行中收到替换请求：新 turn 用新实现，正在跑的 turn 继续用旧实现直到结束再 dispose；
- 卸载插件时 abort 穿透到它正在执行的段/工具，干净退出后再 dispose。

这同时守住回放不变量（§12.6）：每个 turn 的 session log 记录其脏腑/插件装配版本，replay 按当时装配重建，而非用当前版本回放历史。

### 8.3 两层配置

配置不是一个东西，是两层。两者都是"配置"，但改变的东西不同、代价不同，不能混在一个文件里糊过去。

**（一）装配配置——"装哪些插件、每个插件传什么初始 config"**

决定系统的**结构**：mount 哪些插件、按什么顺序叠、每个插件的初始 config 是什么。类比 dsh 的 `cordis.patch.yml` + profile 多层叠加：

- 形式：起步可用 `warpcode.jsonc` 的 `plugins` 段，或独立的装配清单文件；
- 启动时由装配解析脏腑读取，按清单 mount 插件、把 config 传入每个插件的 setup；
- 改它**通常要重启**；运行时 mount/unmount 是瞬时的，若要持久化必须写回装配配置，重启后生效。

**（二）运行时设置——"装配不变时，旋钮怎么拧"**

决定系统的**参数**：选哪个模型、title 长度、主题色、开关某个可选行为。类比 dsh 的 `settings.yaml` + `settings` 服务：

- 形式：独立的设置文件（或仍在 `warpcode.jsonc` 的某段，但语义分开）；
- 由 `config` 脏腑管理，**热重载**——文件变了自动 reload，其他脏腑读自己的 namespace 拿最新值，不重启；
- 只改参数，不改装配结构——不能通过它装/卸插件。

### 8.4 配置系统本身是脏腑

配置解析、文件监听、热更新、namespace 管理……这些能力本身就是脏腑，由插件注册到内核里，不是内核原语。这符合"原语闭合，脏腑开放"：

- **装配解析脏腑**：读装配配置、构造插件列表、传给内核 mount；
- **config 脏腑**：管理运行时设置、监听文件改动、提供 namespace 读写 API；
- 其他脏腑（llm/memory/tool...）读 `qi.zang.config` 拿自己那节配置，而不是各自读文件。

这也解释了为什么配置系统不进内核原语——它是可以替换实现的能力（换文件格式、换远端配置源、换热更新机制），不是必须由内核提供的机制。

## 9. 启动装配：人体如何跑起来

内核是空机制，自己不调任何原语。从空内核到"能处理一个 turn 的人体"，全过程只有插件在调原语，差别只在**装载顺序与角色**——不存在一个绕开插件、直接拿内核注册结构的阶段。

```
1. new Kernel()                       空机制：服务表/作用域/派发引擎，没有人体
2. kernel.mount(base)                 base 插件包：装配出最小可跑人体
3. kernel.mount(memory) / (todo) / …  feature 插件：挂经、补脏、加脉
4. 入口来消息 → driver 造 Qi → runMeridian('central', qi)   气流动，人体跑起来
```

### 9.1 base 插件包装什么

base 包不是内核的一部分，它是"用原语搭出默认人体"的第一个插件，等价于今天 `bootstrap.ts` 的职责但大幅瘦身（不再手工 `new` 一堆对象）。它一次性装齐：

| 装配 | 用的原语 | 说明 |
|---|---|---|
| 中脉 | `defineMeridian('central', [入,裁,谋,行,复,合])` | 造出六段槽位和它们前后的穴道 |
| 六段默认实现 | `segment(...)` | 不是只搭骨架：谋段默认调 `qi.zang.llm`、行段默认委托工具脉，段的默认行为也在这里 |
| 核心脏腑 | `service(...)` | llm、workspace、shell、sessions、config、credentials、fileIndex、lsp 等 |
| 工具脉 | `defineMeridian('tool', [...])` + `replaceSegment('central','xing', …)` | 行段被替换为"去跑工具脉"；含工具注册表脏腑 |
| 驱动 | `service('turnRunner', …)` | 反复 `runMeridian('central', qi)` 的 turn 循环（§4.3），让内核"会跑 turn" |

### 9.2 feature 插件装什么

base 之上，每个能力是一个独立插件，按需 mount/unmount，立即生效：

- **经类**：记忆、todo、活动上下文、诊断、审计——主要调 `on` 在穴道挂针，可附带 `service` 造自己的脏；
- **脏类**：新的 LLM provider、新的 search provider、MCP 连接器（顺带登记外部工具脏腑）；
- **脉类**：替换某段的独立小路，或新增子脉；
- 现实里一个插件常横跨多类（工具插件包就同时造脏+定义脉+替换段+挂针，见 §5.3）。

### 9.3 气何时产生

气**不注册、不是脏腑**，它没有长寿命实例。每来一个 turn，驱动插件现场 `new` 一份 Qi（装入 messages、turn id/state/abort、step 计数、`zang` 定位器），传给 `runMeridian`；turn 结束这份气即废弃。脏腑是跨 turn 存活的"体"，气是 per-turn 流动的"流"，两者生命周期完全不同。

### 9.4 配置在其中的位置

第 2、3 步 mount 哪些插件、用哪个实现，由配置（§8.3）决定；运行时 web/CLI 可随时追加 mount/unmount，重启后回到配置声明的装配。base 与 feature 的边界不是技术硬边界——base 只是"最小可跑人体"那一组默认插件的统称，具体哪些算 base、哪些算 feature 在 stage 文档确定。

## 10. 交互入口

web 页面、VSCode 扩展、CLI 这些直接和用户打交道的组件，**不是经络构件，在中脉之外**（见 §3.1 架构图最上方、§13 映射表末行）。它们不定义段、不挂穴道、不持有脏腑引用；一个入口只做两件事：

1. 把用户输入送进驱动插件造 Qi、启动 turn；
2. 订阅内核 `emit` 的投影事件来渲染。

### 10.1 入口与内核的契约

内核 `emit/subscribe` 的 typed 事件（textDelta/toolCall/usage/turnComplete…，现 runtime 已有 17 个）天然就是**投影事件集**；入口发回内核的是一小组**输入指令**：`sendUserMessage`/`abortTurn`/权限应答（resolve 权限经在 `before:guardedExecute` 发起的确认请求——硬拒绝走 short-circuit，需用户拍板走这条回路）、会话操作、`mountPlugin`/`unmountPlugin`、配置读写。这组"类型化事件 + 指令"就是入口与内核的全部契约，内核不关心对面是浏览器、扩展还是终端。

契约之下是一个**传输中立的 carrier 抽象**，提供两种实现：

| carrier | 用途 |
|---|---|
| **in-process** | 直接调内核对象，零序列化。给 CLI、测试，以及"VSCode 扩展内嵌内核"起步用 |
| **HTTP + WebSocket** | 指令走 HTTP POST，事件走一条下行 WebSocket。给浏览器 web 客户端（v2.0 主界面）用 |

dsh 用 transport-independent 的 apiproxy 让 web/headless/cli 共享同一个 host（`packages/host` + `packages/client/connection`），我们照这个分层，但不抄它的 mux 双流、loopback trust fence 等体量——从我们实际的事件集和上面那几条指令起步，需要远程访问时再加鉴权。

**VSCode 的去向由此清晰**：它降级为一个薄客户端。起步可继续 in-process 承载内核（单进程、性能好），将来想改成"扩展连本地 server"只是换 carrier，业务代码不动；web 必然走 HTTP/WS carrier。

### 10.2 入口自身的组合：不自研 UI 插件运行时

入口（尤其 web 页面）内部当然也要组合——侧边栏、消息流、工具卡片、设置页 tab。但这是 **UI 组合问题，不是 agent 流组合问题**，绝不能让它污染经络内核：内核是 meridian 专用运行时，不懂任何 UI 框架、没有 UI 概念。dsh 在浏览器里另跑一棵 Cordis + 自建 `ui-slots` slot 系统（40 多个 `ui-*` 包），那是为支撑**第三方 out-of-tree 插件带 UI**。warpcode 目前没有这个生态，不自造第二运行时。

**宿主技术栈（2026-11 决策）：React 19 + Vite + TypeScript。** 早期草案曾写"沿用 v1 webview 的 Preact"，定稿时推翻，理由：

1. β4 的拖拽装配画布本质是节点图编辑器，React 生态有 React Flow（@xyflow/react）这类事实标准，Preact 只能赌 compat 层兼容——最复杂的界面不该落在最薄的兼容承诺上；
2. v2 是 DIY 平台，插件作者的人才池/模板/问答生态就是平台引力，React 的普及度是招商优势而非单纯技术口味；
3. Preact 的体积优势在本地 loopback、无冷启动带宽的场景权重为零；
4. v1 已冻结，v1 webview 的 Preact 组件不会被二进制复用（v2 数据模型已是投影事件 + carrier 指令，组件本就要重写），历史选择不构成 v2 约束。v1 文档里的 Preact 表述是冻结产品的历史事实，不改写。

配套选型：状态用手写薄 store（投影事件的 reducer 折叠，useSyncExternalStore，不引 Redux/Zustand）；样式 CSS Modules + design tokens（不引 Tailwind）；β3 代码编辑器用框架无关的 CodeMirror 6（不用 Monaco）；不引路由库（视图就五个，view-state 切换足够）。自研火力仍集中在内核，入口层"能借就借"。

**扩展点与插件 UI 的加载模型（2026-11 决策）：**

- 宿主壳只在确实需要可替换处定义少量扩展点（消息渲染器、工具卡片、设置页 tab、侧边栏区块），每个就是几十行的类型化组件注册表（`Map<string, Component>`），不是框架；**一方内置组件**直接作为宿主原生组件注册，不走 iframe；
- 一个功能插件分**两半**：host 半（脏腑 + 穴道挂载，在内核里）和 client 半（可选 UI 组件），同一 feature 包打包、分别加载，靠投影事件里带的判别字段（类似 dsh 工具的 `presentCall`/`card`）让客户端知道怎么渲染；
- **不受信的 client 半必须跑在沙箱 iframe 里**：`<iframe sandbox="allow-scripts">`（不给 allow-same-origin，origin 为 null）+ postMessage 窄桥。安全推理：β2 server 只绑 loopback 且无鉴权，任何同源脚本都等于持有本机全部能力（可直接 fetch carrier 执行 bash），shadow DOM 只隔样式不隔权限，不是安全边界；null-origin iframe 天然摸不到 loopback，插件 UI 的全部内核交互只能走父窗口的 postMessage 桥，消息面是 carrier 契约的子集（订阅投影事件 + 发既有指令），**没有特权 API**，与 REPL 同权；
- 沙箱换来自洽：iframe 内是独立文档，**插件作者用什么框架与宿主选型解耦**（React/Vue/Svelte/原生皆可）。平台提供框架无关的薄 `@warpcode/ui-bridge`（postMessage 封装 + 类型）与 React 官方模板（与宿主同栈、复制成本最低），但不排斥其他框架；视觉一体靠启动时经桥注入的 CSS design tokens；
- client 半复用 host 半的同一套 esbuild 构建与产物 hash 信任门（trust.json 一次信任覆盖两半），不造第二条信任链；
- 节奏分三期：**β2** 只开插件事件信封（`pluginEvent` 判别载荷）与槽位注册表的缝，仅一方组件使用，不加载第三方 UI；**β3** 随浏览器编程开放 client 半打包与 iframe 加载；等真出现第三个以上外部扩展点、或要支持用户自带 UI 插件时（预计 β4 周期），再把薄注册表升级成正经 slot 系统（Rule of Three）。

> **实现对照（β3 已落地，2026-11）**：client 半经浏览器工作室零终端创作——双半 esbuild
> 构建（React 整包自包含、CSS 打包期内联，孤立工作区由 harness node_modules 兜底解析）、
> host+client 联合 sha256 绑定同一份 trust.json 信任门；iframe 严格
> `sandbox="allow-scripts"` 无 same-origin，postMessage 窄桥协议 v1（握手带字符串设计令牌、
> 26 事件订阅白名单、7 指令白名单、frameId+source 双校验、属主隔离），构件路由 CSP
> `connect-src 'none'` 第二道封网 + 端口精确白名单 frame-ancestors；headless Chrome 实证
> opaque origin（`"null"`）、localStorage SecurityError、fetch TypeError、跨端口内嵌被拦。
> 一处实证偏差：浏览器对 text/javascript 导航只渲染源码不执行，构件路由改返 text/html
> 外壳内联 module 脚本（同 URL、同围栏）。设计与手工验收见
> [β3 stage 规格](stages/v2.0-beta3-browser-programming.md) 与
> [dogfood 手册](dogfood/v2.0-beta3-browser-programming.md)。

### 10.3 与经络模型的边界

| | 内核（经络运行时） | 交互入口 |
|---|---|---|
| 组合原语 | `service`/`defineMeridian`/`on`/`emit` | 组件注册表 + UI 框架 |
| 流动的数据 | Qi（唯一） | 投影事件（单向、只读渲染） |
| 能改气/做功吗 | 能 | 不能，只能发指令 |
| 可替换性 | 插件 mount/unmount | 换一个客户端连上来 |
| 学习/自研重心 | **是** | 否，能借就借、能薄就薄 |

一句话：**自研火力集中在内核，入口是内核投影之上的薄壳，web/VSCode/CLI 是可互换的三个壳。**

## 11. 观测与可调试性

监控、日志、运行时状态查看，在经络模型里**不引入新原语**，是现有原语的组合。不现在设计调试面板的细节，但以下四条架构判断现在钉死——它们决定观测是原生能做出来，还是以后硬贴上去。

### 11.1 构件映射

| 观测能力 | 对应构件 | 说明 |
|---|---|---|
| 运行事件流（发生了什么） | `emit`/`subscribe`（内核原语） | 气流动时沿途投影：textDelta/toolCall/turnStart/turnComplete/error… 是时间序列，订阅即可 tail |
| 活体状态查询（现在什么样） | **观控脏腑**（`qi.zang.debug` 或同类 key） | 持有对内核装配快照、当前 turn、最近事件环形缓冲的只读引用，被调试客户端查询；它读内核状态但不改变流 |
| 性能/耗时统计 | **观脉**（一条经，wrap 针） | 在每个穴道挂 wrap 针计时、统计 token/耗时，emit 性能事件 |
| 运行日志（debug/info/warn/error） | **日志脏腑**（logger service） | 多级别、多 sink（文件/终端/调试面板），持状态、有副作用；**fire-and-forget，写盘失败不影响 turn** |
| 调试查看界面 | 交互入口（调试客户端） | 订阅事件流 + 发指令查观控脏腑，是入口的一种（§10），可独立启用 |
| 会话回放日志 | sessions 脏腑（§8） | 模型可见的一切，为 replay 服务，格式、完整度约束不同 |

### 11.2 四个架构判断

**（一）内核自身可观察——它要用自己的 emit 报告自己。**
插件 mount/unmount、service 注册/替换、经络装配变化、turn 状态迁移、内核未捕获错误，都必须经 `emit` 发出。内核不能是黑盒；观测是一等公民，不是事后加的 print 语句。

**（二）两类日志分开，绝不能混。**
- **会话日志（session log）**：模型可见的一切，服务于回放不变量（§12.6）。重格式、重完整、随会话持久、可重放；
- **运行日志（operational log）**：debug/info/warn/error、性能计时、内部状态，服务于调试与性能监控。可采样、可轮转、可关、不参与回放。

两者来源不同、保留策略不同、消费者不同。观脉/日志脏腑产后者，sessions 脏腑产前者。

**（三）观测在流外，不能影响 turn。**
`subscribe` 是 fire-and-forget，调试面板卡了不能让 agent 卡；日志写盘失败不能让 turn 失败。只有必须影响 turn 的审计（如 session log 落盘失败应中断 turn）才用流内 observe 针，不属于 logger。这是 §4.1 observe 与 subscribe 边界在观测场景的直接应用。

**（四）投影发射点分散、事件目录集中——不设中央"事件组件"。**
只有事件发生处知道事件：段知道来了 text chunk、todo 针知道任务变了，集中发射点要么重复知识要么丢信息。发射归属按"谁普遍知道谁发"：

- **通用事件**（turn 生命周期、textDelta、工具调用、段进入退出、错误）由流水线通用层发射——驱动、六段、工具脉、派发引擎（段进出事件 runMeridian 遍历时天然知道，引擎自己发）。任何自定义工具/特性**免费获得**这批投影：新工具不用自己发 toolCall，工具脉包着所有工具统一发；通用发射点都在 base 装配里，特性插件无从"忘记发"。
- **特性私有事件**（todoUpdated、memoryWritten、skillLoaded、permissionRequested…）由特性插件自己的针发射，并由**同一 feature 包的 client 半**（§10.2）订阅渲染——host 半 emit、client 半画，同生共死，不存在"发了没人画"或"画的等不到"的错配；私有事件缺失只坏该特性自己的 UI。

事件的"全量目录"不靠集中调用点维护，而在**类型层**：`emit<T>(event, payload: T)` 的事件类型表就是目录——核心事件由 base 声明（闭合），特性事件经 TS declaration merging 扩展（与 `qi.zang.xxx` 同机制，§4.4）；读类型表即知系统有哪些投影，运行时另有观控脏腑的事件环形缓冲可查（§11.1）。

具体事件目录、观控脏腑 query 清单、日志格式、调试面板形态等留到 stage 设计（§14）。

> **实现对照（β2 已落地，2026-11）**：本节四条判断由内置 `observability` 插件兑现——
> 24 事件投影目录类型层冻结、观控脏腑（环形缓冲 + 装配/turn/timeline/messages 四 query）、
> wrap 针计时经、日志脏腑（文件 sink 故障不反噬 turn），经 loopback HTTP/WS carrier 在
> React web 壳的事件流 tail / 时间线 / 只读装配树三面呈现。设计与手工验收见
> [β2 stage 规格](stages/v2.0-beta2-observability.md) 与 [dogfood 手册](dogfood/v2.0-beta2-observability.md)。

## 12. 设计红线

v2.0 不可违背的约束，stage 设计与之冲突时以本节为准：

1. **内核是唯一基座**。服务注册表、穴道派发、effect 作用域都由内核提供；不引入第二个并列容器，也不许内核之外另起插件/事件机制。
2. **内核极小、自研、不懂业务**。只含 §4.1 的 3+1+1+1 原语；它**不知道六段、不知道 turn、不知道 agent loop**——这些全是装配。不 vendor Cordis，不引入 LangChain/LlamaIndex/AutoGen/CrewAI/Semantic Kernel/SDK tool runner 等第三方 agent 框架。
3. **经络嵌套最多两级**（中脉 + 脉；子 agent 是中脉递归，不算第三级）。
4. **热插拔必须 turn 安全**。运行中替换脏腑/段/挂载时，正在执行的 turn 继续用旧装配到结束，新 turn 才用新装配；卸载传播 abort 并干净 dispose；每个 turn 记录装配版本以支持 replay。
5. **穴道语义自解释**。挂载必须声明 observe/wrap/short-circuit/insert 之一，禁止"万能中间件"。
6. **模型可见即可回放**。任何到达谋段（LLM 请求）的气必须能从 session log 重建；新增模型可见输入必须新增可落盘的 session 事件；热插拔不破坏此不变量。
7. **可测试、可渐进**。以行为可验证为前提，内核先于插件、一个插件跑通再迁下一个；不做无中间可运行状态的推倒重写。
8. **内核自身可观察**。插件装配变化、服务注册/替换、经络挂载、turn 状态迁移、内核未捕获错误，都必须经 `emit` 发出；内核不能是黑盒。运行日志与会话日志分离，观测在流外不影响 turn（§11.2）。

## 13. 现状映射

把现有代码与已知能力归位到经络构件，作为迁移索引：

| 现状 / 能力 | 是哪种构件 | 归宿 |
|---|---|---|
| `run-agent.ts` 硬编码 for 循环 | 中脉 + 驱动插件 | 六段 + 驱动插件 |
| ToolExecutor + 工具注册表 | 脉 + 脏腑 | 工具脉替换"行"段；`qi.zang.tools` 收录工具 |
| read_file/write_file/edit_file/bash/grep/list_files | 脏腑（工具角色） | 注册进工具注册表的工具脏腑，`execute` 内经 `qi.zang` 调 workspace/shell/fileIndex |
| 记忆（episodic） | 经 + 脏腑 | 记忆经挂 before:ru/after:fu；memory store 是脏腑 |
| Todo 状态 | 经（+ 可选脏腑） | 挂裁段穴道注入；状态放 Qi 或脏腑 |
| PermissionGate / bash-risk / reference 写保护 | 经 | 挂工具脉 before:guardedExecute（short-circuit） |
| 上下文裁剪、prompt section 拼装 | 经 | 挂裁段/谋前穴道（wrap/insert） |
| Session 持久化 | 脏腑 + 经 | session log 是脏腑；落盘挂复段/工具脉 post 穴道 |
| 现有 hooks 8 类事件 | 经的挂载 | observe / wrap / short-circuit |
| LLM provider、Workspace、Shell、FileIndex、LSP | 脏腑 | `qi.zang.*` |
| Credentials、Config | 脏腑 | `qi.zang.credentials/config` |
| Project overview / diagnostics 注入 | 经 | 挂裁段/谋前穴道（insert） |
| 子 agent（run_subagent） | 中脉递归 | 工具脉里的一个工具，内部启动新中脉实例 |
| Runtime 事件（textDelta/toolCall…） | 气的投影 | 段流动时 emit，入口 subscribe |
| bootstrap 手工 `new` 一堆组件 | 装配 | 收敛为内核 mount base 插件，大幅瘦身 |
| 入口（web/VSCode/CLI） | 中脉之外 | 注入输入、订阅投影，不进中脉 |

新增一个 harness 能力只有三个去处：长寿命能力 → 脏腑（`service`）；要观察/改写/拦截流动 → 经（`on`）；替换一整段处理 → 脉（`defineMeridian` + `replaceSegment`）。

## 14. 待定问题

留到 stage 设计阶段：

- **内核 API 与生命周期**：`Context`/`Service`/插件/effect 作用域/穴道派发的精确 TS 接口；依赖声明形状（`inject` 列表 vs 函数参数）；mount/start/dispose 时序；
- **Qi 的精确形状**：字段必填/可选、穴道局部可见性、工具脉子气如何收窄、与现有 `LlmMessage`/todo/usage/abort 的收敛；
- **事件派发模式**：是否需要 Cordis 那样的 emit/parallel/serial/waterfall 四模式，还是穴道四语义已足够；
- 中脉穴道完整清单与精确命名；
- 脏腑 key 命名、类型声明方式、依赖图解析算法（循环依赖检测）；
- **配置系统的开放细节**（方向已定，见 §8.3：分装配配置 + 运行时设置两层，配置系统本身是脏腑）：装配配置格式（jsonc？多层叠加 / patch / profile 做到什么程度）、运行时设置的 namespace 约定与热更新机制、与现有 `warpcode.jsonc` / `auth.json` / `.env` 的收敛方式；
- 现有 `.warpcode/hooks.json` 与 bootstrap 如何迁移到内核插件；
- 工具脉如何向中脉冒泡"继续/结束 turn"信号；
- **交互入口契约的开放细节**（方向已定，见 §10）：投影事件集的最终清单与序列化形状、输入指令的完整集、HTTP/WS carrier 的路由与鉴权（起步仅 loopback，远程访问后补）、in-process 与远程两种 carrier 的一致性测试；
- **入口 UI 组合的开放细节**（宿主栈与 iframe 加载模型已定，见 §10.2）：首批 UI 扩展点的精确清单与注册表类型、postMessage 桥的版本化协议形状、client 半的打包目录约定（`client/` 入口）、`pluginEvent` 信封的 payload schema——均落到 β2/β3 stage 规格；
- **观测的开放细节**（方向已定，见 §11）：投影事件的完整目录与 payload schema、观控脏腑的 query 集（装配快照/当前 turn/事件环形缓冲/服务状态）、运行日志的格式与 sink 配置、性能指标口径、调试面板形态。
