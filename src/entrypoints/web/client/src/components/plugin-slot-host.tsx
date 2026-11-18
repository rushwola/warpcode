/**
 * pluginEvent 槽位宿主（spec §4.3）：把 state.pluginEvents 按插件名路由给注册表。
 *
 * β2 注册表没有任何生产注册方，故本组件在产品形态下渲染空——它存在的意义是
 * 证明"信封 → 注册表 → 渲染"这条缝是通的（vitest 测试生产者 + 测试渲染器）。
 * 未注册插件的信封静默不渲染，完整留痕仍在事件 tail 与 state.pluginEvents。
 *
 * β3 落地调整：沙箱 iframe 宿主没有改写本组件，而是独立成 iframe-host.tsx 落位
 * 右抽屉「插件」tab（spec §7.2）——一方内置可信组件走注册表、不付沙箱税的 β4
 * slot 系统仍以本文件为接入点，两条渲染路径各司其职，chat-view 挂点保持不动。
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
