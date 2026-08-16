/**
 * VSCode OAuth 回调接收器（实现内核 OAuthCallbackReceiver 接口）。
 *
 * OAuth 2.1 PKCE 走 loopback/自定义 scheme 重定向（RFC 8252）。在 VSCode 里，我们用
 * `vscode.window.registerUriHandler` 接住 `vscode://<ext-id>/mcp-callback?code&state`，
 * 而不是在用户机器上另开一个本地 HTTP 端口——这样在远程/容器/web 环境里也能用，且不
 * 需要监听端口的权限。
 *
 * 依赖倒置：内核 src/mcp/oauth/ 只认 OAuthCallbackReceiver 接口，绝不 import vscode。
 * 本文件在 entrypoints 层，把 vscode URI 事件适配成内核能等的 {code,state}。
 *
 * 重要：registerUriHandler 是进程级单例回调，而一次授权流程对应一个 expectedState。
 * 我们只把 state 匹配当前活跃流程的 URI 分发给它；其余忽略（可能是过期/别的实例的回调）。
 */
import * as vscode from "vscode";
import type {
  OAuthCallbackReceiver,
  CallbackListener,
} from "../../runtime/index.js";
import { McpError } from "../../runtime/index.js";

/** UriHandler 回调里我们关心的 query 参数。 */
type CallbackQuery = { code?: string; state?: string; error?: string };

export class VscodeUriCallbackReceiver implements OAuthCallbackReceiver, vscode.Disposable {
  /** 当前等待回调的流程：expectedState → 解析函数。同时只允许一个授权流程在飞。 */
  private pending:
    | {
        expectedState: string;
        resolve: (result: { code: string; state: string }) => void;
        reject: (err: Error) => void;
      }
    | undefined;
  private readonly disposable: vscode.Disposable;

  constructor() {
    // registerUriHandler 在扩展激活期间注册一次即可；URI 到达时统一进 handleUri。
    this.disposable = vscode.window.registerUriHandler({
      handleUri: (uri) => this.handleUri(uri),
    });
  }

  /**
   * 返回的 redirectUri 是 vscode:// URI。授权服务器会把浏览器重定向到它，VSCode 主进程
   * 捕获后回调 handleUri。path 固定 /mcp-callback，query 带 code/state。
   */
  async start(expectedState: string): Promise<CallbackListener> {
    // 若上一个流程还没结束（极少：用户重复点授权），先取消它，避免悬挂 promise。
    if (this.pending) {
      this.pending.reject(new McpError("OAuth flow superseded by a new one.", "cancelled"));
      this.pending = undefined;
    }

    const redirectUri = this.buildRedirectUri();

    return {
      redirectUri,
      waitForCode: (signal) =>
        new Promise<{ code: string; state: string }>((resolve, reject) => {
          this.pending = { expectedState, resolve, reject };

          if (signal) {
            if (signal.aborted) {
              this.rejectPending(new McpError("OAuth cancelled by user.", "cancelled"));
              return;
            }
            signal.addEventListener("abort", () => {
              this.rejectPending(new McpError("OAuth cancelled by user.", "cancelled"));
            });
          }
        }),
      close: async () => {
        // 流程结束（成功/失败/取消）：清掉 pending，但不 dispose UriHandler
        //（它是进程级单例，整个扩展生命周期复用）。
        this.pending = undefined;
      },
    };
  }

  dispose(): void {
    this.rejectPending(new McpError("OAuth receiver disposed.", "cancelled"));
    this.disposable.dispose();
  }

  private handleUri(uri: vscode.Uri): void {
    // 只认 /mcp-callback 路径，其余 URI（别的扩展/命令）忽略。
    if (!uri.path.endsWith("/mcp-callback")) return;

    const query = this.parseQuery(uri.query);
    const pending = this.pending;
    if (!pending) return; // 没有在等的流程，静默忽略。

    // state 不匹配：忽略（可能是旧流程的迟到回调）。内核/UI 靠 state 防 CSRF。
    if (query.state !== pending.expectedState) return;

    if (query.error) {
      this.rejectPending(new McpError(`OAuth error: ${query.error}`, "auth"));
      return;
    }
    if (!query.code) {
      this.rejectPending(new McpError("OAuth callback missing code.", "auth"));
      return;
    }
    this.pending = undefined;
    pending.resolve({ code: query.code, state: query.state ?? "" });
  }

  private rejectPending(err: Error): void {
    const pending = this.pending;
    this.pending = undefined;
    pending?.reject(err);
  }

  /** 构造形如 `vscode://rushwola.warpcode/mcp-callback` 的重定向 URI。 */
  private buildRedirectUri(): string {
    const pkg = vscode.extensions.getExtension("rushwola.warpcode")?.packageJSON;
    // publisher.name 是 vscode URI 的 authority；缺省回退到已知值。
    const publisher = pkg?.publisher ?? "rushwola";
    const name = pkg?.name ?? "warpcode";
    return `vscode://${publisher}.${name}/mcp-callback`;
  }

  /** URI query 解析（VSCode 给的是已解码的 raw query string）。 */
  private parseQuery(raw: string): CallbackQuery {
    const out: CallbackQuery = {};
    for (const pair of raw.split("&")) {
      if (!pair) continue;
      const eq = pair.indexOf("=");
      const key = eq < 0 ? pair : pair.slice(0, eq);
      const value = eq < 0 ? "" : pair.slice(eq + 1);
      if (key === "code" || key === "state" || key === "error") {
        out[key] = decodeURIComponent(value);
      }
    }
    return out;
  }
}

/**
 * VSCode 宿主的浏览器打开器：用 env.openExternal 交给系统浏览器，
 * 而不是内核默认的 spawn open/xdg-open（在某些远程环境不可用）。
 */
export class VscodeBrowserOpener {
  async openExternal(url: string): Promise<void> {
    await vscode.env.openExternal(vscode.Uri.parse(url));
  }
}
