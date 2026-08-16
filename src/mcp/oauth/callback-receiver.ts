/**
 * OAuth 本机回调接收器接口（依赖倒置）。
 *
 * OAuth 2.1 PKCE 用 loopback 重定向（RFC 8252 §7.3）：授权服务器把 code 回传到
 * http://127.0.0.1:<port>/callback?code=...&state=...。这个接口抽象"如何接住这个回调"：
 * - CLI/无头环境用内核实现 LocalHttpCallbackReceiver（起一个临时本地 HTTP server）；
 * - VSCode 环境用扩展的 registerUriHandler 接 vscode:// 回调（入口层注入，内核不 import vscode）。
 *
 * 内核 mcp/oauth/ 只依赖这个接口，不依赖任何具体宿主，保证可测试 + 跨宿主。
 */

/** start() 的返回：接收器已经在监听，authorize 请求应重定向到 redirectUri。 */
export type CallbackListener = {
  /** 已就绪的重定向 URI（含端口与 path）。 */
  redirectUri: string;
  /**
   * 等待并返回回调里的 code/state。只解析 state 与本次 expectedState 匹配的请求；
   * AbortSignal 触发时 reject（用户取消授权）。
   */
  waitForCode(signal?: AbortSignal): Promise<{ code: string; state: string }>;
  /** 关闭接收器（停止监听、释放端口）。幂等。 */
  close(): Promise<void>;
};

export interface OAuthCallbackReceiver {
  /**
   * 启动监听。
   * @param expectedState 本次授权流程的 state；不匹配的回调请求被忽略（返回错误页）。
   */
  start(expectedState: string): Promise<CallbackListener>;
}
