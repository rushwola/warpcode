# context-trim（DIY dogfood 部件）

β4 开工门票之一：**横切拓扑（wrap 针改写 qi.messages）压测件**，不是内置插件、
不进 `DEFAULT_ASSEMBLY_REFS`，也不被任何平台代码 import。

## 它证明什么

- `wrap` 针能在 `before:mou`（模型调用前）就地改写 `qi.messages` 且不截断洋葱链；
- 行为 oracle 是 v1 `src/working-memory/trimmer.ts` 的 `trimOldMessages`
  （system 永留、历史整体裁剪）；v2 版按消息条数做最小裁剪，目的是验证机制而非复刻预算。

## 裁剪规则

- 消息条数 ≤ `TRIM_THRESHOLD`(12)：原样放行；
- 超过：保留全部 `system` 消息 + 最近 `KEEP_RECENT`(6) 条，原地替换数组内容（引用不变）。

## 怎么用

这是文件插件，复制进工作区后走与普通插件完全相同的单轨（构建 → 信任 → 挂载）：

```bash
cp -R examples/diy/context-trim <workspace>/.warpcode/plugins/context-trim
```

然后在 assembly.jsonc 登记 `{ "ref": "file:context-trim" }`（β4.0 后用工作室
「加入装配」动作），重启或手动装载。

## 测试

夹具与本目录源做字节相等守卫（`diy-parts-sync.test.ts`），行为测试在
`test/v2/loader/diy-parts.test.ts`，经真实 esbuild → 信任 → mount 链路。
`trimNeedle` 命名导出是 β4 清单接线（bindings）的素材占位，M2 类型桶落地后补标注。
