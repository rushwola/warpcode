/**
 * 插件 UI 槽位注册表（spec §4.3：β2 只开缝、不装门）。
 *
 * pluginEvent 信封是插件自定义 UI 数据的唯一扩展通道：插件不能私开投影事件名，
 * 想让 client 半画东西只能发 `{plugin, kind, payload}`。client 半按 plugin 名查
 * 渲染器，未命中不渲染（信封仍在事件 tail 与 state.pluginEvents 留痕）。
 *
 * β2 没有任何生产注册方——内置工具卡走 tool-card 自己的注册表，本缝的真实使用者
 * 只有 vitest 测试。iframe 沙箱加载、postMessage 桥等 β3 命题在此零实现。
 */
import type { ReactNode } from "react";

/** 与 contract 的 pluginEvent 载荷同构的结构副本（边界规则五 b 不许值导入）。 */
export interface PluginEnvelope {
  plugin: string;
  kind: string;
  payload: unknown;
}

export type PluginSlotRenderer = (envelope: PluginEnvelope) => ReactNode;

const registry = new Map<string, PluginSlotRenderer>();

/**
 * 注册某插件的槽位渲染器；重复注册同插件 = 替换。返回 Disposer，
 * 测试在 afterEach 里退订，避免模块级注册表跨用例串味。
 */
export function registerPluginSlot(plugin: string, renderer: PluginSlotRenderer): () => void {
  registry.set(plugin, renderer);
  return () => {
    // 只退自己：注册方被后来者替换后，旧 Disposer 不得误删新渲染器。
    if (registry.get(plugin) === renderer) registry.delete(plugin);
  };
}

export function getPluginSlot(plugin: string): PluginSlotRenderer | undefined {
  return registry.get(plugin);
}

/** 仅供测试清空注册表；生产代码没有卸载第三方槽位的场景（β2 也没有第三方）。 */
export function clearPluginSlotsForTests(): void {
  registry.clear();
}
