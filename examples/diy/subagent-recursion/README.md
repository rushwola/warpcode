# subagent-recursion（DIY dogfood 部件）

β4 开工门票之一：**经络递归（同名中脉自递归）压测件**，不是内置插件、
不进 `DEFAULT_ASSEMBLY_REFS`，也不被任何平台代码 import。

## 它证明什么

文件插件能在经络段处理函数内同名自递归，走通内核的 `MERIDIAN_RECURSION`
记账并被 `MAX_RECURSION_DEPTH`(4) 兜底。

## 关键机制：为什么是"段内自递归"而不是循环调用

顺序 `await` 一串 `runMeridian` 会被 `leaveDepth` 在每帧 finally 里把递归计数
还原，永远压不到递归分支。真正的递归必须是**外层帧仍在栈上时再次同名进入**。
本部件因此定义一条 `recurse` 中脉，其 `step` 段在 `recursionBudget` 未耗尽时
于段内再次 `ctx.runMeridian("recurse", qi)`，每次嵌套让递归计数 +1。

## 工具

注册 `tool:subagent`（read_only），入参：

- `task`（必填，非空字符串）；
- `depth`（可选，1..4 整数，缺省 2）——驱动段内自递归层数。

工具内建独立子气（消息隔离、abort 透传），不碰调用方的 qi.messages。

## 深度天花板

`depth` 经 `normalizeDepth` 限制在 1..4；内核实际在第 5 次嵌套重入
（recursion=5）时抛 `NestingDepthError`。`diy-parts.test.ts` 有专门用例
绕过工具校验、直接喂超预算子气，证明兜底来自内核而非工具自查。

## 怎么用

```bash
cp -R examples/diy/subagent-recursion <workspace>/.warpcode/plugins/subagent-recursion
```

登记 `{ "ref": "file:subagent-recursion" }` 后装载，工具 `subagent` 即进入工具注册表。
