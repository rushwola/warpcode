/**
 * pluginEvent 槽位宿主（spec §4.3）：把 state.pluginEvents 按插件名路由给注册表。
 *
 * β2 注册表没有任何生产注册方，故本组件在产品形态下渲染空——它存在的意义是
 * 证明"信封 → 注册表 → 渲染"这条缝是通的（vitest 测试生产者 + 测试渲染器）。
 * 未注册插件的信封静默不渲染，完整留痕仍在事件 tail 与 state.pluginEvents。
 * β3 的 iframe 沙箱接入点就是这里，届时替换渲染器实现即可，数据通道不变。
 */
import { useStore } from "../store-context.js";
import { useClientState } from "../lib/use-store.js";
import { getPluginSlot } from "../lib/plugin-slots.js";

export function PluginSlotHost() {
  const store = useStore();
  const { pluginEvents } = useClientState(store);

  const rendered = pluginEvents
    .map((envelope, index) => {
      const renderer = getPluginSlot(envelope.plugin);
      // key 带序号：同一插件可连发多封，信封本身没有唯一 id，序号在 capped 数组内稳定。
      return renderer ? (
        <div key={`${envelope.plugin}-${index}`} data-plugin-slot={envelope.plugin}>
          {renderer(envelope)}
        </div>
      ) : null;
    })
    .filter((node) => node !== null);

  return rendered.length === 0 ? null : <div>{rendered}</div>;
}
