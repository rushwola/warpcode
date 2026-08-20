# Project Index 前置知识入门

> 这份文档是读 [roadmap.md v1.2 章节](../roadmap.md) 之前的铺垫。它不教你怎么写代码，而是把 v1.2 涉及的、容易卡住的前置概念串起来——每个概念都说清楚"它是什么、解决什么问题、v1.2 拿它干嘛"。读完你应该能顺畅读懂 roadmap，并能在 review 代码时判断某个设计是否合理。

## 目录

1. [先理解问题：agent 在大仓库里怎么找东西](#1-先理解问题agent-在大仓库里怎么找东西)
2. [v1.1 LSP 和 v1.2 Project Index 的关系：显微镜与地图](#2-v11-lsp-和-v12-project-index-的关系显微镜与地图)
3. [代码导航的五个粒度](#3-代码导航的五个粒度)
4. [ripgrep——为什么大家都用它](#4-ripgrep为什么大家都用它)
5. [git plumbing：tracked、untracked 和 `.git/index`](#5-git-plumbingtrackeduntracked-和-gitindex)
6. [模糊匹配（fuzzy finder）是怎么打分的](#6-模糊匹配fuzzy-finder是怎么打分的)
7. [frecency：让搜索"懂你"](#7-frecency让搜索懂你)
8. [为什么用轮询而不是文件监视器](#8-为什么用轮询而不是文件监视器)
9. [FNV 哈希和"签名"——用便宜比较跳过昂贵重建](#9-fnv-哈希和签名用便宜比较跳过昂贵重建)
10. [LSP 是什么，为什么它比正则/tree-sitter 强](#10-lsp-是什么为什么它比正则tree-sitter-强)
11. [LSP 关键方法速查（含 v1.1 已实现 vs v1.2 新增）](#11-lsp-关键方法速查含-v11-已实现-vs-v12-新增)
12. [publishDiagnostics 与诊断的两种消费方式](#12-publishdiagnostics-与诊断的两种消费方式)
13. [Call hierarchy——实时的"依赖图"](#13-call-hierarchy实时的依赖图)
14. [ContentModified 错误：LSP 也在"思考"](#14-contentmodified-错误lsp-也在思考)
15. [tree-sitter、LSP、embedding——三种符号提取路线对比](#15-tree-sitterlspebbedding三种符号提取路线对比)
16. [内存索引 vs 持久化索引——取舍](#16-内存索引-vs-持久化索引取舍)
17. [项目全貌：让 agent 开局不迷路](#17-项目全貌让-agent-开局不迷路)
18. [Reference：跨项目只读挂载是什么](#18-reference跨项目只读挂载是什么)
19. [VSCode 活动编辑器：CLI 没有的独有信号](#19-vscode-活动编辑器cli-没有的独有信号)
20. [运行时热切换：Disposable 与事件](#20-运行时热切换disposable-与事件)
21. [最后：把这些概念拼回 v1.2](#21-最后把这些概念拼回-v12)

---

## 1. 先理解问题：agent 在大仓库里怎么找东西

假设你是 agent，用户说"把登录接口的超时改成 5 秒"。你要做的第一件事是什么？——**找到**登录接口在哪。

小项目（10 个文件）里你可以把所有文件读一遍。大项目（10000 个文件，几十万行代码）里：

- 你不可能读完所有文件（context window 装不下、token 烧不起）
- 你必须用某种方式**快速定位**
- 定位可能要从多个角度：
  - "这是个什么项目？主入口在哪？"
  - "我记得文件名大概叫 `auth.service.ts`"
  - "代码里应该有 `login` 这个词"
  - "我要找处理 POST `/login` 的函数"
  - "这个函数被谁调用了？改它会不会影响别的地方？"
  - "整个项目现在有哪些类型错误？"
  - "公司 SDK 里那个方法是怎么实现的？"（跨项目）

人类程序员靠 IDE（VSCode + Go to Definition/Find References）+ ripgrep + 文件树 + 最近打开列表解决。agent 也需要这一整套——这就是 "project index" 想解决的问题。

**关键认知**：v1.2 不是"一个功能"，而是**一组帮 agent 在大仓库里导航的工具**。它更像地图和指南针，不是一个数据库。

---

## 2. v1.1 LSP 和 v1.2 Project Index 的关系：显微镜与地图

这是理解整个 v1.2 最重要的一节。

### 一句话

**v1.1 给 agent 一双"显微镜"，v1.2 给 agent 一张"全局地图"。两者互补，不重叠。**

| | v1.1 LSP | v1.2 Project Index |
|---|---|---|
| 核心隐喻 | 显微镜 | 地图 |
| 回答的问题 | "**这个符号**是什么？" | "**项目里**有什么？在哪？" |
| 输入 | 必须有精确坐标（file + line + character） | 不需要坐标，凭模糊印象/自然描述就能找 |
| 工作方式 | 你先找到位置，它帮你看懂 | 它帮你找到位置 |
| 数据来源 | LSP server（编译器级语义） | 文件系统 + git + LSP 快照 |
| 覆盖范围 | 单点深挖 | 全局扫视 |

### 为什么 v1.1 单独不够

v1.1 很强大，但它有一个致命的盲区：

```
agent 想查 login 函数的引用
  → lsp { operation: "references", filePath: "src/auth.ts", line: 10 }
                                    ↑
                            你必须先知道这些坐标！
```

agent 第一次接到任务时，它**根本不知道 `src/auth.ts` 存在**，更不知道第 10 行是什么。它必须先：

1. 知道这是个什么项目（v1.2 project_overview）
2. 找到可能叫 auth/login/session 的文件（v1.2 find_file）
3. 搜到包含 "login" 的内容（v1.2 grep 增强）
4. **然后**才能用 v1.1 LSP 查定义/引用/类型

**v1.2 负责"找到它"，v1.1 负责"看懂它、改对它"。**

### 数据也会反向流动

v1.2 不全是 v1.1 的上游——v1.1 LSP server 推送的诊断，会被 v1.2 的诊断注册表收集、聚合成全项目快照注入 prompt。所以它们是双向协作：

```
┌─ v1.2 找坐标 ────────►  v1.1 查语义  ──► 改代码
│                                       │
└────────  v1.1 推送诊断 ◄──────────────┘
            （v1.2 聚合后回灌 prompt）
```

判断某个功能归谁：**用它需不需要先知道文件和行号？需要 → v1.1；不需要 → v1.2。**

---

## 3. 代码导航的五个粒度

v1.2 提供从上到下五个粒度的导航能力：

| 粒度 | 回答的问题 | 工具 | 版本 |
|---|---|---|---|
| **项目全貌** | "这是个什么项目？结构怎样？我现在在哪？" | `project_overview` + system 段 | v1.2.0 |
| **文件名** | "我要找文件名大概叫 xxx 的文件" | `find_file`（fzf + frecency） | v1.2.0 |
| **文件内容** | "哪些文件里出现了这个词？" | `grep`（v1.2.0 流式修大文件 bug；v1.2.1 rg-hybrid + 排序增强） | 已有 |
| **符号语义** | "这个函数的定义/引用/类型/调用者？" | `lsp` 9 op（v1.1）+ `lsp_diagnostics`（v1.2） | v1.1 + v1.2 |
| **跨项目** | "公司 SDK 里那个东西怎么实现的？" | Reference | v1.2.2 |

```
┌─────────────────────────────────────────────────────┐
│  1. 项目全貌     project_overview / system 段        │  ← 看森林
├─────────────────────────────────────────────────────┤
│  2. 文件名导航   find_file（fzf + frecency）         │  ← 找树
├─────────────────────────────────────────────────────┤
│  3. 内容导航     grep 增强（相关性排序 + 元信息）     │  ← 找叶子
├─────────────────────────────────────────────────────┤
│  4. 符号/语义    lsp 9 op(v1.1) + diagnostics 工具  │  ← 看细胞
│                  + workspaceSymbol 增强 + retry      │
├─────────────────────────────────────────────────────┤
│  5. 跨项目       Reference（local + git）            │  ← 看邻林
└─────────────────────────────────────────────────────┘
```

每一层都有独立工具、独立开关、独立价值，可以单独使用也可以组合。

### v1.2 之前 Warpcode 有什么

- ✅ glob 工具（文件名，但要确切模式）
- ✅ grep 工具（文件内容，**纯 JS 正则实现**，无排序、大文件直接跳过）
- ✅ lsp 工具 9 op（v1.1，符号语义）
- ❌ 项目全貌
- ❌ 模糊文件名搜索
- ❌ 跨项目挂载

所以 v1.2 真正补的是"没坐标时怎么找方向"。

---

## 4. ripgrep——为什么大家都用它

[ripgrep](https://github.com/BurntSushi/ripgrep)（命令 `rg`）是一个用 Rust 写的 grep 替代品。你几乎可以把它当成"更快、更聪明的 grep"。

### 它快在哪

- **自动尊重 `.gitignore`**——不会去搜 `node_modules/`、`dist/` 这些你本来就不关心的目录
- **多线程并行**——所有 CPU 核同时搜不同的文件
- **用 Rust 写的**——零启动开销，内存安全
- **优化的正则引擎**——用 finite automaton，避免灾难性回溯

### 常用命令

```bash
rg "login"                    # 在当前目录递归搜 login 这个词
rg "login" -t ts              # 只搜 TypeScript 文件
rg "login" -g "*.service.ts"  # 只搜 .service.ts 结尾的文件
rg "login" --files-with-matches   # 只列出包含这个词的文件名
rg "login" -C 3               # 显示匹配行前后各 3 行上下文
rg "function \w+"             # 支持正则
rg --files                    # 列出所有被搜索的文件（不搜内容）
```

### Warpcode 现状：grep 是纯 JS，不是 ripgrep

看 [src/tools/grep.ts](../src/tools/grep.ts) 就知道，现在的 grep 工具**没用 ripgrep**：它用 `workspace.walkFiles()` 遍历候选文件、逐个读进内存、按行 `split`、用 JS `RegExp.test()` 匹配。

这样做的好处是**零外部依赖**（不要求用户机器装 rg），但代价：

- 大仓库慢（单线程、每文件读全量）
- **大文件直接跳过**——超过 `MAX_FILE_BYTES` 的文件不搜，会产生**假阴性**：agent 得到 "No matches found"，但匹配其实在文件后半截
- 二进制检测简陋（只判断是否含 `\0`）

### v1.2.0：先修正确性（纯 JS 流式，不引入 rg）

大文件假阴性是**正确性 bug**，不等到体验打磨版。v1.2.0 用最小补丁修掉：

- `readFileWithMeta` 返回 `truncated=true` 时，**不再整文件跳过**
- 改用 `fs.createReadStream` + `readline` 逐行流式扫描这个文件
- 逐行匹配、逐行计入结果，同样受 `MAX_GREP_MATCHES` 上限约束
- 前 8KB 扫 `\0` 做二进制检测
- 约 50 行局部改动，不引入 rg、不改工具签名

v1.2.0 发布时 agent 在大文件上不会再被骗，但性能还是单线程——排序和 rg 留到 v1.2.1。

### v1.2.1：改成 rg-hybrid（性能 + 排序）

v1.2.1 的"grep 增强"在 v1.2.0 已修正确性的基础上，把底层换成**优先 ripgrep、不可用就回退纯 JS**，解决性能和排序。

#### `@vscode/ripgrep` 是什么（重要，先澄清命名误会）

它**不是 VSCode 扩展**，而是微软发布的一个普通 npm 包，里面直接打包了 win/darwin/linux 五个平台的 rg 二进制：

```
node_modules/@vscode/ripgrep/bin/
├── rg-darwin-arm64
├── rg-darwin-x64
├── rg-linux-arm64
├── rg-linux-x64
└── rg.exe
```

代码里 `require("@vscode/ripgrep")` 只返回当前平台二进制的**绝对路径字符串**，然后 `child_process.spawn(那个路径, args)` 调用即可。它不 import 任何 VSCode API，在纯 Node.js CLI、Electron、VSCode 扩展里都能用。名字里的 "vscode" 只表示维护方是 VSCode 团队，不表示运行时依赖。

#### 两个发布物都打包

- **VSCode vsix**：esbuild 把 `@vscode/ripgrep` 标 external，打包时把 `bin/` 整个复制进 vsix
- **npm 包**：`@vscode/ripgrep` 列在 `dependencies` 里，`npm install -g warpcode` 自动装

**用户不需要 `brew install ripgrep`、不需要开着 VSCode、不需要网络**——装上 Warpcode 就有 rg。

#### 为什么不学 opencode 运行时下载

opencode 的方案是 `which rg` → `~/.cache/opencode/bin/rg` → 首次用 grep 时从 GitHub Releases 下载。Warpcode 不这么做：

- Warpcode 定位**本地 agent，必须离线可用**——企业内网、飞机、VPN 断掉时 grep 不能挂
- 运行时下载要自己维护 7 个平台的 URL/解压/checksum，多一份故障模式
- `@vscode/ripgrep` 由 VSCode 团队维护，几亿用户在用，版本一致性和安全更新有保障
- npm 包大约 8MB（五个平台全打包），对一个已经带 LSP 集成的 agent 工具不是负担

#### 具体策略

1. **包内二进制优先**：`require("@vscode/ripgrep")` 拿到路径直接 spawn
2. **系统 `rg` 作为可选**：如果 `which rg` 找到的版本比包内新（或用户用配置强制），优先系统版；否则一律用包内版（行为可预测，不被用户机器上的旧 rg 坑）
3. **JS 回退保底**：require 失败（罕见：二进制被杀毒删、平台不在五者之内）时回退到 v1.2.0 的纯 JS 流式实现，grep 不报错
4. **FileIndex 兜底文件列表**：项目不是 git 仓库时，用 `rg --files --hidden` 列文件（v1.2.0 就引入了 rg 进程依赖，同一根二进制）
5. **参数安全**：用 arg 数组 spawn（不用 shell 字符串拼接，防注入）；传绝对路径作为搜索根
6. **退出码语义**：rg 退出码 `0`=有匹配、`1`=无匹配（不是错误）、`2`=真错误
7. **正则语法差异兜底**：JS 正则支持反向引用等 Rust regex 不支持的特性；rg 因正则语法返回码 2 时，自动回退到纯 JS 实现——两种语法都覆盖
8. **在 rg 结果上加排序/frecency**：用 `rg --json` 拿结构化输出（行号/列/mtime/是否二进制），按 mtime/匹配密度/frecency/文件类型重排，把最相关的顶到前面

**关键认知**：ripgrep 是"即搜即走"——**不建索引**，每次都从头扫描。现代 SSD + 多线程下，全量扫描百万行代码只要几百毫秒，建索引反而成了负担。Warpcode 自己不存全文索引，把这件事完全交给 rg。

---

## 5. git plumbing：tracked、untracked 和 `.git/index`

> 词汇扫盲：plumbing（管道命令）= git 的底层命令，日常 `git add`/`git commit` 是 "porcelain"（瓷命令，用户友好的包装）。v1.2 用到几个 plumbing 命令。

### tracked vs untracked

```bash
$ ls
src/  new-file.ts  README.md

$ git ls-files              # 列 tracked 文件（git 已经在管的）
src/index.ts
src/auth.ts
README.md

$ git ls-files --others     # 列 untracked 文件（git 还没管的）
new-file.ts
```

- **tracked**：已经 `git add` 过的文件，git 记录了它们
- **untracked**：你新建但还没 `git add` 的文件

### v1.2 为什么要区分这两类——双阶段构建

```typescript
// 伪代码
const tracked = await exec("git ls-files --recurse-submodules")
//  ↑ 这个命令极快，因为它直接读 .git/index 二进制文件，不扫描磁盘

buildIndex(tracked)  // 立刻先建索引，agent 马上能搜

// 后台再慢慢找 untracked（要遍历工作目录，慢一些）
exec("git ls-files --others --exclude-standard").then(untracked => {
  mergeIntoIndex(untracked)
})
```

这就是 Claude Code FileIndex 的**双阶段构建**——先给一个能用的（tracked），再补全（untracked）。

### `.git/index` 是什么

`.git/index` 是一个二进制文件，是 git 的"暂存区"。**每次 `git add`、`git commit`、`git checkout`、`git rm` 都会修改它的 mtime**。

v1.2 的增量更新策略是：

```
每 5 秒：
  stat('.git/index') 看 mtime 变了没
    ├─ 变了 → 重新拉文件列表（git add/checkout 等操作发生了）
    └─ 没变 → 不做事（省掉全量重建）
```

为什么这招聪明？tracked 文件的任何变动都必过 `.git/index`，它就是文件系统变化的"聚合信号"。untracked 文件变化不会改 `.git/index`（新建但没 add），所以才需要"5 秒保底轮询"兜底。

---

## 6. 模糊匹配（fuzzy finder）是怎么打分的

你在 VSCode 里按 `Cmd+T`，输入 `authsvc`，它能匹配到 `auth.service.ts`。这背后就是 fuzzy matching。

### 核心思想

不是精确匹配，而是**字符按顺序出现**即可，然后根据"匹配得多优雅"打分。query = `"abc"`：

- `abc.ts` ✅ 连续匹配，最好
- `a_b_c.ts` ✅ 字符都在但有间隔
- `axbyc.ts` ✅ 间隔更大
- `xabc.ts` ✅ 但首字符没匹配上（扣分）
- `cba.ts` ❌ 顺序错了，不匹配

### fzf 风格的打分模型

Claude Code 的 FileIndex 抄的就是 fzf/nucleo 的算法。简化版：

```
基础分：每匹配一个字符 +16

加分：
  +8  路径分隔符后的首字符（a 在 /a 里）
  +6  camelCase 边界（S 在 myService 里）
  +4  连续匹配（前一字符也匹配）
  +8  整个字符串的首字符

减分：
  -3  gap 开始（匹配中间突然断了）
  -1  gap 延续（每多断一个字符）
```

所以 `auth.service.ts` 对 `authsvc` 匹配分很高：
- `auth` 连续匹配（+4 × 3）
- `.s` 是分隔符后首字符（+8）
- `svc` 连续匹配

而 `author_survey_calc.ts` 匹配分会低很多（中间有长 gap）。

### 字符位图：O(1) 预过滤

如果有 10 万个文件，每个都完整走打分算法，每次搜索可能要几十毫秒。FileIndex 用一个极快的预过滤：

```typescript
// 每个路径预计算一个 26 位的位图（a-z 哪个出现过）
"auth.ts" → a=1, u=1, t=1, h=1 → 位图

// 搜索 "abc" 时先算 query 位图
// 用位运算一次比较：
if ((pathBitmap & queryBitmap) !== queryBitmap) continue
//  ↑ 路径连 a/b/c 三个字符都凑不齐，直接跳过，根本不进入打分
```

这是一个 O(1) 的整数比较，一次就能拒绝约 89% 的路径。剩下 11% 才走详细打分。**这就是 10 万文件也能毫秒级返回的原因。**

### 其他细节

- **smart case**：query 全小写 → 不区分大小写；query 含大写 → 严格匹配
- **test 文件降权**：含 `test` 的路径分数稍调低，大部分时候你要找的是源码不是测试
- **top-k**：只保留最好的 N 个结果，用升序数组二分插入，不对全部结果排序
- **basename 加权**：文件名部分的匹配比目录路径部分权重更高（`auth` 匹配 `auth.ts` 比匹配 `src/auth/util.ts` 更相关）

**关键认知**：这些是**工程技巧**，不是 AI。整个算法 200 行 TS 就能实现，不需要任何数据库或机器学习。

---

## 7. frecency：让搜索"懂你"

frecency = **fre**quency（频率）+ re**cency**（新鲜度）。这个词最早由 Firefox 的地址栏发明（你输入网址时，它根据你"多久前访问过、访问过几次"排序）。

### 为什么需要它

纯 fuzzy 匹配有一个问题：你搜 `auth`，可能匹配到 50 个文件：

```
docs/auth.md
examples/auth/README.md
src/auth/controller.ts
src/auth/provider.ts
src/auth/service.ts
test/auth.test.ts
...
```

纯字符串打分排序可能把 `docs/auth.md` 排第一（因为它短、匹配连续）。但你刚编辑过 `src/auth/provider.ts`，而且读了 3 次 `src/auth/service.ts`——**这两个才是你真正想要的**。

### v1.2 怎么做

维护一个**内存** Map：

```typescript
Map<path, {
  score: number,       // 累积访问分
  lastAccessed: number // 最后访问时间
}>
```

**boost 时机**：agent 用这些工具命中文件时加分——

- `read_file`
- `edit_file` / `write_file`
- `find_file`（agent 从搜索结果里选了某个）
- `grep`（v1.2.1：结果里某个文件被后续 read 了）

**最终排序公式**（实现时调权重）：

```
finalScore = fuzzyScore       × 0.7   // 字符串匹配还是主要的
           + frecencyBoost    × 0.2   // 你最近/多次访问的
           + mtimeRecency     × 0.1   // 磁盘上最近改过的
```

### 为什么不持久化

- 重启后从零积累，前几分钟搜索"不熟"，但这完全可接受（agent 一个会话里通常读几十个文件，几分钟就够建立信号）
- 避免 SQLite/文件依赖，符合"零新运行时依赖"原则
- 没有一致性问题（文件被删/改名/移动后，脏数据自然过期）
- Claude Code 没做 frecency（只有 test 降权）；opencode 用的 FFF 原生库支持但**没启用** frecency DB。这是 Warpcode 的差异化增强。

### 和 mtime 的区别

- **frecency**：agent **在 Warpcode 里**访问过这个文件多少次、多久前
- **mtime**：文件在磁盘上**最后被修改**的时间（谁改的都行）

两个是独立信号，互补：一个反映"这个 agent 的使用习惯"，一个反映"项目最近的活跃区域"。

---

## 8. 为什么用轮询而不是文件监视器

为什么不用 [chokidar](https://github.com/paulmillr/chokidar) 或 `fs.watch` 监听文件变化？变了立刻更新不是更好吗？

### 1. 大仓库 watch 开销大

`fs.watch` 在 macOS 上底层是 FSEvents，在 Linux 上是 inotify。watch 10000 个文件要消耗内核资源，而且：

- 编辑器保存文件会触发多次事件（写临时文件、rename、chmod…）
- `node_modules`、`.git` 这种深层目录必须小心排除
- 网络挂载盘上经常失效
- 跨平台行为不一致

### 2. 延迟 5 秒对 agent 场景完全可接受

- agent 不是实时编辑器，它晚 5 秒知道新文件不影响正确性
- `.git/index` mtime 信号已经覆盖了 95% 的真实变化（tracked 文件变动）
- 剩下 5%（untracked 新文件）5 秒后也能看到

### 对比

| 方案 | 优点 | 缺点 |
|---|---|---|
| chokidar/fs.watch | 实时 | 复杂、跨平台坑、大仓库开销 |
| `.git/index` mtime + 5s 轮询 | 简单、可靠、零内核资源 | 最长 5 秒延迟 |
| 完全不更新，重启才更新 | 最简单 | 用户要手动重启 |

v1.2 选中间方案。Claude Code 用了这招，在几十万文件的 Chromium 仓库里也跑得很好。

---

## 9. FNV 哈希和"签名"——用便宜比较跳过昂贵重建

每次轮询都重新跑 `git ls-files` + 重建 FileIndex 也浪费——如果文件列表根本没变呢？

比较新列表和旧列表是否完全相同，需要把 10 万个字符串逐个比较，也是开销。**Claude Code 的招：FNV-1a 哈希 + 采样签名。**

### FNV-1a 是什么

一个非常简单、非常快的非加密哈希算法：

```typescript
function fnv1a(str: string): number {
  let hash = 0x811c9dc5  // 初始值（魔法数字）
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}
```

它把任意字符串变成一个 32 位整数。两个不同字符串大概率有不同哈希（碰撞概率极低，对这种场景够用）。

### 采样签名

把 10 万个字符串逐个哈希也要时间。Claude Code 做了采样——**每 500 个路径只哈希 1 个，末尾一定哈希**：

```typescript
function signature(files: string[]): string {
  const n = files.length
  const step = Math.max(1, Math.floor(n / 500))
  let hash = 0x811c9dc5
  for (let i = 0; i < n; i += step) {
    hash = mix(hash, fnv1a(files[i]))
  }
  hash = mix(hash, fnv1a(files[n - 1]))  // 末尾必采
  return `${n}:${hash.toString(16)}`     // 长度 + 哈希
}
```

346k 文件只哈希 700 个，<1ms 完成。签名和上次一样就跳过整个重建。

### 为什么采样不会漏

- 文件数量变了 → 签名字符串里的 `n` 立刻不同
- 中间某个文件改名/删除 → 采样点会采到
- 末尾加了新文件 → 末尾强制采样

唯一可能漏的：采样步长内同时发生两个改动互相抵消。概率极低，下一次（5 秒后）就能修。

**关键认知**：工程里很多时候不需要 100% 准确，**99.9% 准确 + 简单便宜** 远胜 **100% 准确 + 昂贵**。

---

## 10. LSP 是什么，为什么它比正则/tree-sitter 强

LSP = Language Server Protocol，来自微软的开放标准。

### 它解决什么问题

以前每个编辑器要为每种语言写智能提示，M×N 的工作量。LSP 把这个关系倒过来：

```
┌────────────┐    JSON-RPC     ┌─────────────────┐
│  Editor    │ ◄─────────────► │  Language       │
│  (client)  │   stdio/socket  │  Server         │
└────────────┘                 │  (e.g. gopls)   │
                               └─────────────────┘
```

- **编辑器**只实现一次 LSP 客户端
- **语言团队**只实现一次 LSP server
- 两边通过标准化的 JSON-RPC 消息对话

例子：TypeScript → `typescript-language-server`，Python → `pyright`，Rust → `rust-analyzer`，Go → `gopls`，C/C++ → `clangd`。

### 为什么它比正则强

正则只能看到"文本长什么样"：

```typescript
/function\s+(\w+)/
```

这会：
- ✅ 匹配 `function login() {}`
- ❌ 漏掉 `const login = () => {}`（箭头函数）
- ❌ 漏掉方法简写 `{ login() {} }`
- ❌ 误匹配注释里的 `// function login is deprecated`
- ❌ 完全无法回答"`login` 是哪个类型的方法、参数类型是什么"

LSP server 是**带类型系统的编译器前端**：解析 AST、做类型推断、跟踪作用域、理解模块系统。

### 为什么它比 tree-sitter 强

[tree-sitter](https://tree-sitter.github.io/) 是增量解析器生成器，很多编辑器用它做语法高亮。它能生成 AST，但**不做类型分析、不做跨文件符号解析**。

| 能力 | 正则 | tree-sitter | LSP |
|---|---|---|---|
| 语法解析 | ❌ | ✅ | ✅ |
| 增量更新 | N/A | ✅ | ✅ |
| 错误恢复 | ❌ | ✅（容错强） | ✅ |
| 跨文件符号 | ❌ | ❌ | ✅ |
| 类型推断 | ❌ | ❌ | ✅ |
| 查找引用 | ❌ | 有限 | ✅ |
| 调用层次 | ❌ | ❌ | ✅ |
| 诊断（类型错误） | ❌ | ❌ | ✅ |

**关键认知**：LSP server 本身就是一个**现成的、高质量的、增量的、带类型信息的代码索引器**。你自己用 tree-sitter 重写一遍质量差一个数量级，还得追着语言新语法跑。这就是 thin harness 哲学。

---

## 11. LSP 关键方法速查（含 v1.1 已实现 vs v1.2 新增）

LSP 协议有几十个方法。这是 Warpcode 用到的完整清单：

### 文件同步方法

| 方法 | 作用 |
|---|---|
| `textDocument/didOpen` | 通知 server "我打开了这个文件"（懒加载，agent 第一次查某文件时才 open） |
| `textDocument/didChange` | 通知文件内容变化（agent 编辑后同步） |
| `textDocument/didSave` | 通知文件保存了（触发 server 重新诊断） |
| `textDocument/didClose` | 通知文件关闭（释放资源） |
| `textDocument/publishDiagnostics` | server **主动推送**诊断 |

### 查询方法

| 方法 | 回答什么问题 | 状态 |
|---|---|---|
| `textDocument/hover` | "悬停显示什么？"（类型+文档） | ✅ v1.1 |
| `textDocument/definition` | "这个符号在哪定义？" | ✅ v1.1 |
| `textDocument/references` | "这个符号在哪被引用？" | ✅ v1.1 |
| `textDocument/implementation` | "这个接口有哪些实现？" | ✅ v1.1 |
| `textDocument/typeDefinition` | "这个符号的类型定义在哪？" | 🆕 v1.2 |
| `textDocument/documentSymbol` | "这个文件里有哪些函数/类/变量？" | ✅ v1.1 |
| `workspace/symbol` | "整个工作区搜某个名字的符号" | ✅ v1.1（v1.2 增强：空 query、kind 过滤） |
| `textDocument/prepareCallHierarchy` | "这个位置是不是函数？给我调用图入口" | ✅ v1.1 |
| `callHierarchy/incomingCalls` | "谁调用了这个函数？" | ✅ v1.1 |
| `callHierarchy/outgoingCalls` | "这个函数调用了谁？" | ✅ v1.1 |

> ⚠️ 旧版 roadmap 曾把 incoming/outgoing calls 列在 v1.2 名下，实际上它们已经随 v1.1 发布。v1.2 在 LSP 层补的是 `typeDefinition`、`workspace/symbol` 增强、独立诊断工具和重试机制。

### 一个具体例子

Agent 想知道"谁调用了 `login`"：

```
1. Agent 调用 lsp:
   { operation: "incomingCalls", filePath: "src/auth.ts", line: 10, character: 10 }

2. Warpcode 发两个 LSP 请求:
   → textDocument/prepareCallHierarchy
   ← CallHierarchyItem { name: "login", kind: Function, uri: "...", range: {...} }

   → callHierarchy/incomingCalls
   ← [ { from: { name: "handleSubmit", uri: "src/login-page.ts" },
         fromRanges: [{ start: {line: 15} }] } ]

3. Warpcode 格式化返回:
   Incoming calls to login (src/auth.ts:10):
   - handleSubmit() at src/login-page.ts:15
```

这就是"调用图"——但**没有预存图**，LSP server 现场查。

---

## 12. publishDiagnostics 与诊断的两种消费方式

Diagnostic（诊断）= VSCode 里看到的红色波浪线：语法错误、类型错误、lint 警告、未使用变量。

### 推送模型

LSP 诊断是**推送**模型，不是请求-响应：

```
Server                          Client (Warpcode)
  │  textDocument/publishDiagnostics  │
  │  { uri: "file:///a.ts",           │
  │    diagnostics: [{ severity: 1,   │
  │      range: {...}, message }] }   │
  │ ───────────────────────────────► │
```

server 会在文件打开、编辑、后台分析完成、依赖安装后主动推。

### v1.1 做了什么（已经实现）

v1.1 已经接收这些推送，并做了：

1. **push/pull 双通道**：被动接收 push，编辑后主动 pull 一次（5s 超时）
2. **dedupe**：按 `(code, severity, message, source, range)` 去重
3. **编辑后注入**：agent edit/write 文件后，把诊断作为 `<diagnostics>` 块**追加到工具结果**后面

这就是为什么 v1.1 之后 agent 改完文件就能看到错误——不用主动查。

### v1.2 补什么

v1.1 只能"改完文件被动看诊断"，v1.2 补两个缺口：

1. **主动查询工具 `lsp_diagnostics`**：agent 想做"修复所有类型错误"任务时，可以主动查全项目错误，不用先改一个文件触发
   ```jsonc
   { "scope": "workspace", "severity": "error" }
   { "scope": "file", "filePath": "src/auth.ts" }
   ```

2. **全项目诊断 system prompt 段**：每轮（节流）把当前 workspace 未解决的 error 摘要注入 `<workspace_diagnostics>` 段，让 agent 开局就知道"整个仓库哪里红了"
   - LRU 跨轮去重（说过的错误不重复说）
   - 最多 30 条，按文件分组，Error 优先
   - **不阻塞 turn**：500ms 超时拉不到就跳过本轮

### 为什么要 LRU 截断

rust-analyzer 在大项目可能报几千条 warning。不限制的话：

- 占内存
- token 烧光
- 关键错误被淹没

所以策略是：LRU 最多 500 文件、每文件最多 10 条、总共最多 30 条、Error 优先。**不是信息越多越好，给 agent 的信息要筛选、排序、截断。**

---

## 13. Call hierarchy——实时的"依赖图"

roadmap 早期版本写过"dependency graph"（依赖图），后来被 call hierarchy 取代。原因值得讲清楚。

### 预建依赖图 vs 实时查询

```
方案 A：预建依赖图（已放弃）
  启动时：扫描所有文件，解析 AST，构建 "函数 → 调用的函数" 映射表
  查询：查表
  问题：
    - 文件改了要更新映射（增量逻辑复杂）
    - 跨语言要为每种语言写解析器
    - 解析错了就一直错（stale）
    - 不理解类型（同名方法分不出来）

方案 B：LSP 实时查询（v1.1 已实现）
  启动时：什么都不做
  查询："谁调用了 login？" → LSP server 现场算
  优势：
    - 永远最新（server 自己做增量）
    - 类型准确
    - 跨语言由各语言 server 处理
    - 不占磁盘
  代价：
    - 首次查询慢（但 LSP server 内部有缓存）
    - 不能"一次性看到全项目调用图"（但 agent 其实也不需要）
```

### Agent 真的需要全项目调用图吗

实际上**很少**。agent 的工作模式是：

1. 改一个函数 → 想知道"谁会受影响" → 查 incoming calls
2. 读一个函数 → 想知道"它依赖什么" → 查 outgoing calls
3. 定位某个函数的调用点 → 查 references

它几乎不会问"给我整个项目的函数调用关系图"——那个图对 LLM 来说太大也没用。所以**不存图，按需查**是对的。

---

## 14. ContentModified 错误：LSP 也在"思考"

你发一个 `references` 请求给 rust-analyzer，它可能返回：

```json
{ "code": -32801, "message": "ContentModified" }
```

这不是 bug，是 LSP 协议的**正常状态码**，意思是：

> "你请求的那个位置，我算到一半文件已经变了，结果可能过期了，你重试吧。"

发生在：
- agent 正在发请求，同时另一个工具修改了文件
- LSP server 正在后台重建索引，还没跟上
- 文件被外部程序改动

### v1.2 怎么处理

指数退避重试 3 次：

```
第 1 次失败 → 等 500ms 重试
第 2 次失败 → 等 1000ms 重试
第 3 次失败 → 等 2000ms 重试
还失败 → 返回错误给 agent，让它决定怎么办
```

这是从 Claude Code 抄的模式，处理 LSP"还没准备好"的标准做法。所有 LSP 请求统一走这个重试包装，不是每个 op 单独写。

---

## 15. tree-sitter、LSP、embedding——三种符号提取路线对比

调研时经常会看到这三个词被混在一起，它们完全不同：

### tree-sitter

- **是什么**：增量解析器生成器，能把代码解析成 AST
- **理解深度**：语法层（能分辨函数/类/注释，但不懂类型）
- **典型用途**：语法高亮、代码折叠、结构化选择
- **代表产品**：GitHub 代码搜索、Atom 编辑器

### LSP

- **是什么**：协议 + 语言服务器，是编译器前端的服务化
- **理解深度**：语义层（类型、作用域、跨文件引用）
- **典型用途**：IDE 智能提示、跳转、重命名
- **代表产品**：VSCode、所有现代 IDE

### Embedding / 向量搜索

- **是什么**：用 AI 模型把代码编码成高维向量，按"语义相似度"搜索
- **理解深度**：统计语义（"这段代码大概是做认证的"）
- **典型用途**：自然语言搜代码、相似代码推荐
- **代表产品**：Sourcegraph、Cursor、GitHub Copilot workspace search

### ROI 对比

| 场景 | tree-sitter | LSP | embedding |
|---|---|---|---|
| "找所有叫 login 的函数" | ✅ | ✅ | 能但浪费 |
| "找 login 函数的定义和引用" | ❌ | ✅ | ❌ |
| "找处理认证的代码"（自然语言） | ❌ | ❌ | ✅ |
| "这个变量的类型是什么" | ❌ | ✅ | ❌ |
| "重构时哪些文件会受影响" | 有限 | ✅ | 模糊能 |

v1.2 选 LSP 是因为：agent 95% 的需求是"精确定位"和"语义理解"，不是"自然语言模糊找"；embedding 需要额外模型调用（成本、延迟、隐私问题），结果不精确，agent 还得再核对一遍。

**未来**：如果有强需求，可以加 embedding 搜索作为第四种工具，但不和 LSP 抢位置，也不进 v1.2。

---

## 16. 内存索引 vs 持久化索引——取舍

你可能会问：为什么不把索引存到磁盘（SQLite），下次启动秒开？

### 两种方案

```
方案 A：内存索引（v1.2 选这个）
  启动：空的
  第一次搜索：触发全量扫描（几百毫秒）
  之后：在内存里查（微秒级）
  关闭：全部丢弃
  下一次启动：重来

方案 B：持久化索引（SQLite / 文件）
  首次启动：全量扫描 + 写磁盘（慢）
  第二次启动：从磁盘加载（快）
  文件变化：增量更新磁盘数据（复杂）
```

### 为什么不选 B

1. **一致性成本极高**：
   - `git checkout` 切分支，1000 个文件变了，怎么更新索引？
   - 外部编辑器改了文件呢？
   - 索引和实际代码不一致（stale）比没索引更危险——agent 相信了错误答案
   - 每次查询都要检查"索引是否最新"，省下来的时间又花掉

2. **启动省的那点时间不重要**：Warpcode 是长会话，用户开始打字前几百毫秒的索引构建早就完成了。

3. **SQLite 是新依赖、新故障模式**：数据库损坏、schema 迁移、并发锁、跨平台路径问题。

4. **LSP server 自己已经持久化了**：rust-analyzer 写 `target/`，clangd 写 `.cache/clangd/`——这些是 server 自己的事，harness 不需要管。

### 什么时候才需要持久化

- 巨大 monorepo（几百万文件）——那时该用 Sourcegraph/Zoekt 这种专门服务
- 团队级共享索引
- 跨会话的搜索历史（但 frecency 重启从零积累在 agent 场景不是问题）

Warpcode 目标是**本地、单机、程序员日常开发**，内存索引够用。

---

## 17. 项目全貌：让 agent 开局不迷路

这是 v1.2 的第 1 层，也是两个参考实现（Claude Code、opencode）都**没有**的——Warpcode 新增。

### 问题

agent 接到任务时对项目一无所知，只能自己 `ls` + `cat README` + `cat package.json` 摸索，浪费 3-5 个 tool call 和几千 token。这些信息 99% 的任务开局都需要，却每次都重新探索。

### 方案：`project_overview` 工具 + 首轮注入

**工具输出**（结构化文本，限 2KB 以内）：

- **项目类型**：检测 `package.json` / `go.mod` / `Cargo.toml` / `pyproject.toml` / `pom.xml` / `build.gradle` / `CMakeLists.txt` 等标记，列出主语言和框架
- **主入口**：从 package.json `main`/`bin`、go.mod、Cargo.toml、README 标题启发式提取
- **README 摘要**：读前 30 行（标题 + 第一段），不整篇塞
- **模块结构**：顶层目录列表 + 每个目录一句话（如果有 README），最多 12 个
- **git 状态**：当前分支、最近 5 条 commit、未提交改动数
- **规模**：文件总数、各语言文件数 top 5
- **VSCode 活动上下文**（仅 VSCode 入口，v1.2.1）：当前打开文件、最近 3 个打开过的文件
- **Reference**：已挂载的引用目录列表（v1.2.2）

### 注入策略（不是每轮都注入）

- 新会话第一轮：作为 system prompt priority 段（类似 v0.12 memory 段）
- 用户显式调用 `project_overview`：返回完整内容
- 文件数量/git HEAD 变化：标记缓存失效，下一轮重新注入
- 开关 `features.projectOverview`（默认 true）

### 为什么是 2KB

agent 的 context window 虽然大，但每 KB 都在烧 token。项目全貌只需要"让 agent 有方向感"，不需要把整个 README 和目录树塞进去。agent 感兴趣的部分它自己会用 `read_file` 深挖。

---

## 18. Reference：跨项目只读挂载是什么

这是 v1.2 唯一从 opencode 抄的、Claude Code 没有的功能（v1.2.2）。

### 场景

你在开发 `my-app`，但经常要看公司内部 SDK `@company/sdk` 的源码。现在的做法：装到 `node_modules/`（可能是压缩过的、没类型）、去 GitHub 网页搜、或者 `cd` 到另一个目录开另一个会话。

### Reference 做什么

在 `warpcode.jsonc` 里声明：

```jsonc
{
  "references": {
    "docs": "../shared-docs",
    "sdk": {
      "path": "../company-sdk",
      "description": "公司内部 SDK 源码，排查 SDK 行为时参考"
    },
    "design-system": {
      // 完整 git URL（推荐，任何 host 都能用）
      "repository": "https://github.com/company/design-system.git",
      "branch": "main",
      "description": "设计系统组件实现"
    },
    "internal-lib": {
      // GitHub owner/repo 简写（等价于 https://github.com/company/internal-lib.git）
      // 仅对 github.com 生效；GitLab/Bitbucket 等必须写完整 URL
      "repository": "company/internal-lib",
      "branch": "main",
      "description": "内部工具库"
    },
    "infra": {
      // SSH 格式也支持
      "repository": "git@github.com:company/infra.git",
      "branch": "main"
    }
  }
}
```

然后：

1. 本地 reference → 直接用那个路径
2. 远程 reference → Warpcode 自动 `git clone` 到 `~/.warpcode/repos/<host>/<path>[@<branch>]`，后台定期 `git fetch && git reset --hard`
3. Agent 可以读这些目录，但**路径必须带 `@<name>/` 前缀**（见下节）
4. 但**不能写**——reference 是只读的

### 路径语法：`@ref/path`（重要）

reference 路径和 workspace 路径**必须在语法上分开**，否则有歧义：

```
read_file("sdk/src/auth.ts")
  → 到底是 workspace/sdk/src/auth.ts 还是 reference sdk？
  → 如果 workspace 里恰好有 sdk/ 目录，会直接命中 workspace 文件
```

Warpcode 采用 **`@<ref-name>/<path>`** 语法（抄 opencode）：

```
read_file("@sdk/src/auth.ts")              ← 明确读 reference sdk
read_file("sdk/src/auth.ts")               ← workspace 内相对路径
read_file("@design-system/src/Button.tsx") ← 读远程 reference
grep({ pattern: "login", scope: "reference:sdk" })       ← 只搜 sdk
grep({ pattern: "login", scope: "all" })                 ← workspace + 所有 reference
```

解析顺序（`resolveSafePath`）：

1. **先匹配 `@name/` 前缀**——有就走 reference 分支，查 `referenceService.roots`，找不到名字直接报错（不当作 workspace 路径）
2. **再走 workspace 路径**——常规相对/绝对路径解析

两条分支互斥，不可能冲突。搜索结果里来自 reference 的文件路径**也带 `@ref/` 前缀返回**，agent 拿到结果想 read 时路径能直接复用。

system prompt 里会明确教 agent：

```xml
<available_references>
你可以读取以下外部项目（只读）。路径必须以 @name/ 开头：
- @sdk/         公司内部 SDK
- @design-system/   设计系统组件

示例：
  read_file "@sdk/src/auth.ts"
不要写成 sdk/src/auth.ts（那会被当成 workspace 内相对路径）。
</available_references>
```

### 为什么不直接让 agent 读任何路径

**安全**。Warpcode 的核心防护之一是"agent 默认只能动 workspace 内的文件"。如果它随便读 `~/.ssh/`、`/etc/passwd`，那是灾难。

Reference 用一个新权限类别 `external_directory` 解决：

```
默认：agent 不能访问 workspace 外的任何路径

如果配置了 references.sdk（路径 ~/code/sdk）：
  → ~/code/sdk/ 下所有文件加入 external_directory 白名单
  → agent 用 @sdk/... 前缀可以 read/grep/find_file/lsp
  → 但仍然不能读 ~/Documents、~/.ssh 等其他路径
  → 对 @sdk/... 的写操作（edit/write/bash 写命令）硬拒
```

这是最小权限原则：**只开你明确授权的那个目录**。

### 为什么 agent 只看到"有 description 的 reference"

```jsonc
"references": {
  "docs": { "path": "../docs", "description": "API 文档" },
  "legacy": { "path": "../legacy" }  // 没 description
}
```

只有带 description 的会被写进 system prompt 的 `<available_references>` 段告诉 agent。`legacy` 虽然权限上可访问，但 agent **不知道它存在**——除非用户提到或 grep 结果意外出现。这样你可以挂一堆参考目录但不污染 agent 上下文。

### 关 reference 不删缓存

`~/.warpcode/repos/` 里 clone 下来的仓库，关掉 `features.references` 后**保留不删**，下次启用免重 clone。这是刻意设计：clone 大仓库可能要几十秒，别因为一次开关就重来。

---

## 19. VSCode 活动编辑器：CLI 没有的独有信号

这是 v1.2.1 的一项增强，概念上值得单独讲——它体现了"VSCode 是主要界面"这个定位带来的独特能力。

### 信号是什么

VSCode 扩展 host 能通过 `vscode.window` API 拿到：

- `vscode.window.activeTextEditor`：用户**当前正在看**的文件和光标位置
- `vscode.window.visibleTextEditors`：用户当前**可见的所有编辑器**（分屏等）
- `vscode.window.visibleTextEditors` 的历史：最近打开过的文件

CLI/TUI 入口**永远拿不到**这些信号——它们没有"编辑器标签页"的概念。

### 为什么对 agent 极有价值

用户现在打开 `src/auth/provider.ts`，光标在第 42 行，然后切到 Warpcode 面板说"这里超时改成 5 秒"。

如果 agent 能看到活动编辑器，它**立刻知道"这里"指的是哪**，不用反问"你说的是哪个文件"。这是最强的"用户现在关心什么"信号，比任何上下文推断都准。

### v1.2.1 怎么用

- 把活动文件 + 最近 3 个打开文件注入 `project_overview` 输出
- 作为 system prompt 的一个可选段（类似 v0.18 VSCode 已有的 selection context 思路）
- 随编辑器切换实时更新（通过 `vscode.window.onDidChangeActiveTextEditor` 事件）
- 用户可以在设置里关（隐私考虑）

这是 Warpcode 作为 **VSCode 优先** agent 的核心差异化——CLI 工具抄不了。

---

## 20. 运行时热切换：Disposable 与事件

v1.2 所有能力都要求"开关能实时生效，不重启"。这背后是一个标准模式。

### 生命周期接口

```typescript
interface Disposable {
  dispose(): void
}

interface Configurable {
  applyConfig(prev: Config, next: Config): void
}
```

每个 v1.2 模块都长这样：

```typescript
class FileIndex implements Disposable {
  private timer: NodeJS.Timeout | null = null
  private paths: string[] = []

  applyConfig(prev: Config, next: Config) {
    if (prev.features.projectIndex === next.features.projectIndex) return
    if (next.features.projectIndex) this.start()
    else this.stop()
  }

  start() {
    this.timer = setInterval(() => this.refresh(), 5000)
    this.refresh()
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.paths = []
  }

  dispose() { this.stop() }
}
```

### 事件流

```
用户在 VSCode 设置页点开关
  │
  ▼
runtime.config.updateConfigField("features.projectIndex", false)
  │  （jsonc-parser 字段级 patch，保留注释）
  ▼
runtime 发出 configChanged 事件
  │
  ├─► FileIndex.applyConfig()          → stop()
  ├─► ProjectOverviewService.applyConfig() → 撤段
  ├─► LspDiagnosticRegistry.applyConfig()  → 取消订阅
  └─► ReferenceService.applyConfig()       → 清白名单
  │
  ▼
下一轮 assembleModelInput() 重新读 tool registry
  → find_file 工具不再注册
  → 工具列表里没有它了
  │
  ▼
Agent 下一轮对话根本看不到 find_file → 无感知切换完成
```

### 为什么"工具列表天然热切换"

Warpcode 的 prompt 组装（v0.11 的 `assembleModelInput()`）每轮都重新跑：

```
每轮 model call：
  1. 收集所有工具定义
  2. 过滤掉当前 disabled 的
  3. 序列化成 LLM API 要的格式
  4. 发给模型
```

所以关掉一个工具不需要"通知模型"——下一轮模型收到的 tool list 里就没它了。

### 四个开关

| Flag | 默认 | 控制 |
|---|---|---|
| `features.projectIndex` | true | FileIndex + find_file + frecency |
| `features.projectOverview` | true | project_overview 工具 + 首轮注入 |
| `features.lspDiagnostics` | true | lsp_diagnostics 工具 + workspace 诊断段（v1.1 编辑后诊断不受它控制） |
| `features.references` | false（实验性） | Reference 全部 |

grep 增强不加开关（只改排序不改结果集；排序出问题 agent 仍能拿到完整结果）。

### 关键不变量

1. **正在跑的工具不打断**——v0.19 turn 状态机保证一个 turn 跑完再切换
2. **LSP server 进程不动**——v1.2 所有 LSP 增强都在 client 侧，server 端无感知
3. **Reference 缓存不删**——`~/.warpcode/repos/` 留着，重开免 clone

---

## 21. 最后：把这些概念拼回 v1.2

读 roadmap 时，你应该能对应上：

| roadmap 里说的 | 用到了哪些章节 |
|---|---|
| **第 1 层 project_overview** | [§17 项目全貌](#17-项目全貌让-agent-开局不迷路)、[§19 VSCode 活动编辑器](#19-vscode-活动编辑器cli-没有的独有信号) |
| **第 2 层 find_file** | [§3 五粒度](#3-代码导航的五个粒度)、[§5 git plumbing](#5-git-plumbingtrackeduntracked-和-gitindex)、[§6 fuzzy 打分](#6-模糊匹配fuzzy-finder是怎么打分的)、[§7 frecency](#7-frecency让搜索懂你)、[§8 轮询](#8-为什么用轮询而不是文件监视器)、[§9 FNV 签名](#9-fnv-哈希和签名用便宜比较跳过昂贵重建)、[§16 内存取舍](#16-内存索引-vs-持久化索引取舍) |
| **第 3 层 grep 增强** | [§4 ripgrep](#4-ripgrep为什么大家都用它)、[§7 frecency](#7-frecency让搜索懂你) |
| **第 4 层 LSP 补强** | [§10 LSP 是什么](#10-lsp-是什么为什么它比正则tree-sitter-强)、[§11 LSP 方法表](#11-lsp-关键方法速查含-v11-已实现-vs-v12-新增)、[§12 诊断](#12-publishdiagnostics-与诊断的两种消费方式)、[§13 call hierarchy](#13-call-hierarchy实时的依赖图)、[§14 ContentModified](#14-contentmodified-错误lsp-也在思考) |
| **第 5 层 Reference** | [§18 Reference](#18-reference跨项目只读挂载是什么) |
| **v1.1 ↔ v1.2 关系** | [§2 显微镜与地图](#2-v11-lsp-和-v12-project-index-的关系显微镜与地图) |
| **功能开关热切换** | [§20 热切换](#20-运行时热切换disposable-与事件) |
| **不做 SQLite/tree-sitter/embedding** | [§15 三种路线对比](#15-tree-sitterlspebbedding三种符号提取路线对比)、[§16 持久化取舍](#16-内存索引-vs-持久化索引取舍) |
| **"thin harness + external engines"** | [§10 LSP 为什么强](#10-lsp-是什么为什么它比正则tree-sitter-强)、[§15 路线对比](#15-tree-sitterlspebbedding三种符号提取路线对比) |

---

## 推荐的进一步阅读

- **ripgrep 实战**：在你的项目里跑 `rg --help`，常用的 10 个参数试一遍
- **LSP 官方文档**：https://microsoft.github.io/language-server-protocol/ — 不必通读，"Key Concepts"章节和 "Diagnostic"、"Call Hierarchy" 的 spec 看看
- **fzf 算法**：fzf 作者写的 [打分算法说明](https://github.com/junegunn/fzf#scoring)
- **frecency 原始论文**：https://en.wikipedia.org/wiki/Frecency（Firefox 地址栏的设计）
- **VSCode LSP 样例**：https://github.com/microsoft/vscode-extension-samples/tree/main/lsp-sample — 跑一遍就懂 LSP 是什么
- **Warpcode 内部**：读 [src/lsp/](../src/lsp/)（v1.1 已实现的 LSP 集成）和 [docs/stages/](.) 里 v1.1 相关的设计文档

读完这份文档，再回头看 roadmap v1.2 章节，应该顺畅多了。有不清楚的地方随时问。
