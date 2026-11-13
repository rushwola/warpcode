# 代码通读指南（readthrough）

本目录存放**人工通读代码的导航文档**：面对一个重要模块，按什么顺序读、每站要回答
什么问题、配哪个测试和规格、哪些不变量要边读边对照。

与相邻目录的分工：

- `docs/learning/`：读代码**之前**的前置概念科普（frecency、LSP、git plumbing……），
  不绑定具体代码路径；
- `docs/stages/`：每个版本的**设计规格**，讲"为什么这么设计、要做成什么"；
- `docs/readthrough/`（本目录）：设计落地后的**代码阅读路线**，讲"按什么顺序读懂实现"。

## 命名约定

一份文档对应一个模块/阶段，文件名与规格或模块同名，便于互查，例如：

- `v2.0-alpha1-kernel.md` ↔ `docs/stages/v2.0-alpha1-kernel.md` ↔ `src/v2/kernel/`

## 索引

| 文档 | 模块 | 配套规格 |
|---|---|---|
| [v2.0-alpha1-kernel.md](v2.0-alpha1-kernel.md) | v2 经络内核 α1（`src/v2/kernel/`） | [stages/v2.0-alpha1-kernel.md](../stages/v2.0-alpha1-kernel.md) |
