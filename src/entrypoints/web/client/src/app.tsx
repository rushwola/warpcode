/**
 * App：三栏壳与视图状态路由（β2 M3）。
 *
 * 无路由库：三层 view-state（rail/main/drawer）就是全部导航，纯客户端枚举。
 * 切到装配树时按 spec §8.3 自动收抽屉（解剖图独占主区）；视图变化写 localStorage。
 */
import { useEffect, useState } from "react";
import type { ClientStore } from "./lib/store.js";
import { useClientState, persistView } from "./lib/use-store.js";
import { useFontScaleEffect, useRegionFontScale } from "./lib/use-settings.js";
import { UiBridgeHost } from "./lib/ui-bridge-host.js";
import { BridgeHostContext } from "./components/iframe-host.js";
import { StoreContext } from "./store-context.js";
import { Sidebar } from "./shell/sidebar.js";
import { Drawer } from "./shell/drawer.js";
import { StatusBar } from "./shell/status-bar.js";
import { ChatView } from "./views/chat-view.js";
import { AssemblyView } from "./views/assembly-view.js";
import { StudioView } from "./views/studio/studio-view.js";
import { CanvasView } from "./views/canvas/canvas-view.js";
import { BodyView } from "./views/body/body-view.js";
import { SettingsModal } from "./components/settings-modal.js";
import styles from "./styles/app.module.css";

export function App({ store }: { store: ClientStore }) {
  const state = useClientState(store);
  const { view } = state;
  // 设置弹窗开关是临时 UI 态，不进任何持久化——刷新后弹窗默认关闭，符合桌面习惯。
  const [settingsOpen, setSettingsOpen] = useState(false);

  // 窄桥宿主在 effect 里创建：StrictMode 模拟卸载时经 cleanup dispose 再重建，
  // 避免全局 message 监听器跨世代泄漏；卡片 effect 依赖 host 实例，重建后自动补登记。
  const [bridgeHost, setBridgeHost] = useState<UiBridgeHost | null>(null);
  useEffect(() => {
    const host = new UiBridgeHost(store);
    setBridgeHost(host);
    return () => {
      host.dispose();
      setBridgeHost(null);
    };
  }, [store]);

  // 视图三态持久化：刷新保持；effect 在 StrictMode 双调用下幂等（同值覆写）。
  useEffect(() => {
    persistView(view);
  }, [view]);

  // 字号设置 → 根 CSS 变量：运行期改档即时生效（首帧前的预绘制在 main.tsx）。
  useFontScaleEffect();
  // 主区域（会话/装配树）容器覆写点；输入区 composer 嵌套其内部，跟随链自动穿过它。
  const mainRef = useRegionFontScale("main");

  // 抽屉在对话与部件工作室两态可同屏（spec §8.1 布局图）；装配树保持全屏独占。
  const drawerOpen = view.drawer !== "closed" && view.main !== "assembly";
  const shellClass = [
    styles.body,
    view.rail === "rail" ? styles.rail : "",
    drawerOpen ? styles.withDrawer : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <StoreContext.Provider value={store}>
      <BridgeHostContext.Provider value={bridgeHost}>
        <div className={styles.shell}>
          <div className={shellClass}>
            <Sidebar onOpenSettings={() => setSettingsOpen(true)} />
            <main ref={mainRef} className={styles.main}>
              {view.main === "body" ? (
                <BodyView />
              ) : view.main === "assembly" ? (
                <AssemblyView />
              ) : view.main === "studio" ? (
                <StudioView />
              ) : view.main === "canvas" ? (
                <CanvasView />
              ) : (
                <ChatView />
              )}
            </main>
            {drawerOpen ? <Drawer /> : null}
          </div>
          <StatusBar />
          <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />
        </div>
      </BridgeHostContext.Provider>
    </StoreContext.Provider>
  );
}
