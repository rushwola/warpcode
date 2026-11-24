/**
 * 浏览器入口（β2 M3）：组装 store → 挂载快照三连 → 渲染 App。
 *
 * baseUrl 恒取当前 origin：生产形态由 loopback server 同源静态托管，
 * dev 形态经 Vite proxy 同源转发，两种部署都不需要配置服务端地址。
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.js";
import { createClientStore } from "./lib/store.js";
import { loadStoredView } from "./lib/use-store.js";
import { applyFontScale, loadSettings, resolveFontScale } from "./lib/settings.js";
// 文件面 REST 客户端与 WS store 并列组装一次，经 context 下发工作室子树。
import { PluginFilesClient } from "../lib/plugin-files-client.js";
import { FilesClientContext } from "./views/studio/studio-client-context.js";
import { BodyClient } from "../lib/body-client.js";
import { BodyClientContext } from "./views/body/body-client-context.js";
import "./styles/tokens.css";

// 首帧之前先落地持久化字号：tokens.css 只给 scale=1 的静态阶梯，若等 React 挂载后
// 再由 effect 改档，用户保存过大字号时会看到一帧默认尺寸的跳动（FOUC）。
// applyFontScale 会把整组字号 token 的字面 calc 写到 :root（分区覆写同理，见 settings.ts）。
const initialSettings = loadSettings();
applyFontScale(
  document.documentElement,
  resolveFontScale(initialSettings.fontScaleId).scale,
);

const store = createClientStore(window.location.origin, {
  initialView: loadStoredView(),
});
// 文件面客户端与 store 同 origin：生产由 loopback server 同源托管，dev 走 Vite proxy。
const filesClient = new PluginFilesClient(window.location.origin);
const bodyClient = new BodyClient(window.location.origin);

// 挂载期快照失败不阻塞渲染：对话面不依赖观测人体，空态由各视图自行表达。
void store.mount().catch((error: unknown) => {
  console.error("[warpcode] 挂载快照失败，进入降级模式：", error);
});

const container = document.getElementById("root");
if (!container) throw new Error("#root 挂载点缺失");

createRoot(container).render(
  <StrictMode>
    <FilesClientContext.Provider value={filesClient}>
      <BodyClientContext.Provider value={bodyClient}>
        <App store={store} />
      </BodyClientContext.Provider>
    </FilesClientContext.Provider>
  </StrictMode>,
);
