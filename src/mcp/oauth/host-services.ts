/**
 * OAuth 宿主服务接口（由入口层注入）。
 *
 * 内核 mcp/oauth/ 不直接 import vscode / child_process：
 * - OAuthCallbackReceiver：VSCode 用 registerUriHandler，CLI 用本地 HTTP；
 * - BrowserOpener：VSCode 用 env.openExternal，CLI 用 open/xdg-open/start。
 * 两者都给了默认实现（LocalHttpCallbackReceiver + 系统浏览器命令），入口层可覆盖。
 */
import type { OAuthCallbackReceiver } from "./callback-receiver.js";

export interface BrowserOpener {
  openExternal(url: string): Promise<void>;
}

/** 入口层经 CreateRuntimeOptions.hostServices 注入的 OAuth 相关宿主能力。 */
export interface OAuthHostServices {
  oauthReceiver?: OAuthCallbackReceiver;
  browserOpener?: BrowserOpener;
}
