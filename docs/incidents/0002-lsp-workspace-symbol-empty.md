# LSP workspace/symbol 打开测试文件后永久返回空

- **状态**：✅ 已修复——warmup 排除测试文件 + 减少每类语言 warmup 文件数（v1.1 阶段）
- **影响范围**：TypeScript 项目 + 首次调用 workspace/symbol + 项目含 `.test.ts`/`.spec.ts` 等测试文件且被 tsconfig 排除
- **不影响**：documentSymbol / hover / definition 等单文件操作；测试文件被 tsconfig include 的项目；其他语言（未经证实，但 tsserver 特有机制）
- **首次发现**：v1.1 LSP 集成开发中，2026-08-18
- **修复**：v1.1 开发中同天修复，见 `src/tools/lsp-tool.ts` `warmupWorkspaceForSymbol`

## 症状

`workspaceSymbol "User"` 在新会话中首次调用返回空结果。经过 warmup（打开一批文件）和轮询后仍然为空，但 `documentSymbol` 对具体 TS 文件能正常返回符号。

更诡异的是：**打开 1-6 个普通 TS 文件时 workspace/symbol 工作正常（21 个结果），但一旦打开第 7 个文件（`index.test.ts`），约 500ms 后结果骤降为 0，且永不恢复。**

## 排查过程

### 第一层假象：server 没启动

最初以为是 LSP server 没有启动。因为 `workspace/symbol` 是无文件操作，原来的 `runAll` 只遍历已连接的 client，server 从未 spawn 过。

→ 修了 warmup：空结果时主动打开文件，触发 server 启动。但还是空。

### 第二层假象：warmup 打开的文件不对

加调试日志后发现 warmup 打开的 40 个文件全是 `.json` / `.js` 等配置文件，TS 文件一个都没有——`walkFiles` 按目录顺序遍历，根目录的低价值文件占满了名额。

→ 修了按扩展名分组 + 排除低价值扩展名。但 TS 文件打开后 workspace/symbol 还是空。

### 第三层：tsserver 的懒加载

观察到 `documentSymbol` 能正常返回结果，但 `workspace/symbol` 不行——说明文件确实被打开了，但 workspace 级的索引没建好。tsserver 是懒加载的，`didOpen` 通知本身不触发项目分析，需要一个语义请求（documentSymbol/hover）来"踢一脚"。

→ 加了 kick 机制：warmup 后对每种语言发一个 documentSymbol。但结果有时有有时没有。

### 最终定位：测试文件破坏了 workspace/symbol

写了一个纯 Node 探针（直接用 `typescript-language-server --stdio`），控制变量对比：

| 打开文件 | 结果 |
|---------|------|
| 1 个 TS（main.ts） | 21 个结果，稳定 10 秒 |
| 6 个 TS（都非测试） | 21 个结果，稳定 |
| 7 个 TS（含 index.test.ts） | 21 个 → 500ms → 0 → 永远 0 |
| 2 个（main.ts + index.test.ts） | 21 个 → ~500ms → 0 |

**只要打开一个被 tsconfig exclude 的测试文件，workspace/symbol 就会在约 500ms 后永久失效。**

## 根因

`tsserver` 的多 project 机制：

1. `tsconfig.json` 的 `exclude` 列表包含 `**/*.test.ts` 和 `**/*.spec.ts`
2. 只打开主项目文件时，tsserver 用 **config project**（基于 tsconfig.json），workspace/symbol 正常
3. 打开一个被 exclude 的 `.test.ts` 文件时，tsserver 为它创建一个独立的 **inferred project**
4. 此时 `workspace/symbol` 请求似乎走了 inferred project（或两个 project 的 workspace symbol 索引冲突/覆盖了），结果变成空
5. 即使后续关闭测试文件，workspace/symbol 也不会恢复（需要重启 server）

这是 tsserver 的一个行为特性——它的 workspace/symbol 实现在多 project 场景下有问题。inferred project 的 workspace/symbol 可能根本不工作（因为它没有项目边界，不知道要搜哪些文件）。

**反直觉的点**：打开更多文件应该让搜索范围更大、结果更多，但实际恰恰相反——打开了一个"不该打开"的文件反而让所有结果都消失了。

## 修复

`src/tools/lsp-tool.ts` 的 `warmupWorkspaceForSymbol` 函数两处修改：

1. **排除测试文件**：跳过 `.test.`、`.spec.`、`__tests__/`、`__spec__/` 等测试模式的文件
   - 测试文件的符号对 workspace 搜索价值较低
   - 避免触发 tsserver 的 inferred project，保护主项目的 symbol 索引

2. **每类语言 warmup 文件数从 8 降到 3**
   - tsserver 会通过 import 链自动发现项目里的其他文件（打开 1 个入口文件就能搜到整个项目的符号）
   - 打开太多文件没有额外收益，反而增加触发各种 server 边缘行为的风险

### 为什么不采用其他方案

- **"先关闭测试文件再查 workspace/symbol"**：LSP 没有可靠的方式知道哪些文件是测试文件导致的问题，而且关闭后索引不一定恢复
- **给 tsserver 传特殊初始化选项**：试过 `workspaceSymbol.maxRowCount` 等配置，不生效；TS LS 的初始化选项里没有控制这个行为的开关
- **等 tsserver 修复**：不知道这是 bug 还是设计行为，等不起

## 教训

1. **LSP 行为差异大，不能假设**：每个 language server 的 workspace/symbol 实现差异很大——有的基于已打开文件（tsserver），有的能扫整个项目（gopls），有的根本不支持。写 harness 时要针对不同 server 做适配，不能假设"既然是 LSP 就应该都一样"。

2. **探针法是排查第三方服务 bug 的利器**：当怀疑问题出在第三方组件（tsserver）而不是自己的代码时，写一个最小化的纯探针脚本，排除所有自家代码的干扰，能快速定位根因。这次用 Node.js + stdio + Content-Length 手搓 LSP 客户端，200 行代码就把问题复现并定位了。

3. **更多 ≠ 更好**：直觉上"warmup 打开越多文件，符号搜索越全"，但实际打开 3 个就够了，打开 8 个反而引入了 bug。当系统行为是非线性的时候，直觉会骗你。

4. **三层嵌套 bug 的排查方法**：每修一层就以为"这下好了吧"，结果还有下一层。这种时候不要急着下结论，用控制变量法（探针）逐层验证，直到找到最底层的根因。
