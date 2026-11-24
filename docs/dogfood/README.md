# 手工验证手册（dogfood）

本目录存放**人坐在终端前执行的验收手册**：每个阶段的自动化测试（vitest）覆盖不了的
交互层——信任询问、热重载手感、Ctrl+C 中断、真实 provider 多轮对话——按什么步骤操作、
每步预期看到什么、哪些现象是已知边界而非 bug。

"dogfood" 沿用 roadmap 与各阶段规格的既有用词（内部自测、自己 dogfood 自己的产物）。

与相邻目录的分工：

- `docs/learning/`：读代码**之前**的前置概念科普，不绑定具体代码路径；
- `docs/stages/`：每个版本的**设计规格**，讲"为什么这么设计、要做成什么"；
- `docs/readthrough/`：设计落地后的**代码阅读路线**，讲"按什么顺序读懂实现"；
- `docs/dogfood/`（本目录）：落地后的**手工验收路线**，讲"怎么用手把它跑一遍并确认行为"；
- `docs/usage/`：面向使用者的**功能说明**，dogfood 面向贡献者做阶段验收。

## 命名约定

一份手册对应一个阶段，文件名与 `stages/` 规格同名，便于互查，例如：

- `v2.0-alpha2-base.md` ↔ `docs/stages/v2.0-alpha2-base.md`（§14.3 手工 dogfood）

手册只写自动化覆盖不到的部分；已被 vitest 锁定的行为在附录里列表指明测试位置，不重复手工步骤。

## 索引

| 手册 | 阶段 | 配套规格 |
|---|---|---|
| [v2.0-alpha2-base.md](v2.0-alpha2-base.md) | v2.0-α2 base 装配（loader / runtime / headless REPL） | [stages/v2.0-alpha2-base.md](../stages/v2.0-alpha2-base.md) |
| [v2.0-alpha3-tool-meridian.md](v2.0-alpha3-tool-meridian.md) | v2.0-α3 工具脉（做功回路 / 权限三态 / DIY 工具） | [stages/v2.0-alpha3-tool-meridian.md](../stages/v2.0-alpha3-tool-meridian.md) |
| [v2.0-beta2-observability.md](v2.0-beta2-observability.md) | v2.0-β2 观测与调试（HTTP/WS carrier / web 最小壳 / 观测三面） | [stages/v2.0-beta2-observability.md](../stages/v2.0-beta2-observability.md) |
| [v2.0-beta3-browser-programming.md](v2.0-beta3-browser-programming.md) | v2.0-β3 浏览器编程（工作室闭环 / 沙箱 iframe / 七路由 / 信任重询） | [stages/v2.0-beta3-browser-programming.md](../stages/v2.0-beta3-browser-programming.md) |
| [v2.1-l1-body-package.md](v2.1-l1-body-package.md) | v2.1-L1 自定义人体（引擎 / 全局人体库 / .warpbody / 人体库页） | [stages/v2.1-l1-custom-body.md](../stages/v2.1-l1-custom-body.md) |
