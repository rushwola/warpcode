/**
 * `warpcode v2 serve` 子命令：loopback HTTP/WS server 的进程入口。
 *
 * 与 repl-v2 的关键差异：不传 permissionRequester 接缝——web 模式的插件信任与
 * 工具授权全部走 createV2Runtime 缺省的 PermissionGate（投影 permissionRequested
 * 事件 → 浏览器 PermissionCard → respondPermission 指令回路），装配期询问也由
 * 网关的 5 分钟超时兜底，进程内没有 readline 可问。
 *
 * 关闭序列（spec §6.6）：信号到达 → 停 HTTP/WS（拒绝新连接、掐存活 socket）
 * → runtime.dispose()（逆序卸载插件，在飞 turn 等 flight 排空）→ 进程退出。
 */
import { createV2Runtime, type V2Runtime } from "../../v2/runtime/index.js";
import { createWebServer, DEFAULT_WEB_PORT, type WebServerHandle } from "./server/index.js";

export interface RunServeOptions {
  /** 工作区根；缺省 process.cwd()，与 REPL 入口对齐。 */
  root?: string;
  /** 原始参数（"serve" 之后的部分），目前只认 --port。 */
  args?: string[];
}

/** 极简参数解析：只支持 --port <n> 与 --port=<n>，未知参数 loud fail 不猜测。 */
function parsePort(args: string[]): number {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === "--port") {
      const value = args[i + 1];
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`--port 需要 0–65535 的整数，收到：${String(value)}`);
      }
      return parsed;
    }
    if (token?.startsWith("--port=")) {
      const parsed = Number(token.slice("--port=".length));
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`--port 需要 0–65535 的整数，收到：${token}`);
      }
      return parsed;
    }
    if (token) throw new Error(`未知参数：${token}（v2 serve 仅支持 --port <n>）`);
  }
  return DEFAULT_WEB_PORT;
}

export async function runWebServe(options: RunServeOptions = {}): Promise<number> {
  const root = options.root ?? process.cwd();
  const port = parsePort(options.args ?? []);

  // 延迟初始装配：先让 runtime 的机制件（loader/网关/carrier）就位但不跑 loadAssembly，
  // 等 HTTP/WS 监听起来之后再装配业务插件。否则未信任的 file 插件会在监听前把
  // loadAssembly 挂在信任门上——PermissionGate 的超时定时器 unref 不续命，事件循环
  // 零句柄导致进程静默 exit 0，而浏览器又连不上一个尚未监听的端口去应答（启动死锁）。
  const runtime: V2Runtime = await createV2Runtime({
    root,
    deferInitialAssembly: true,
  });
  let server: WebServerHandle | undefined;
  let shuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    // 信号重入保护：Ctrl+C 按两次不该触发两遍关闭序列。
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`\n收到 ${signal}，正在关闭 web server…\n`);
    try {
      await server?.close();
      await runtime.dispose();
      process.exit(0);
    } catch (error) {
      process.stderr.write(
        `关闭失败：${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exit(1);
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  try {
    server = await createWebServer({ runtime, port, workspace: root });
  } catch (error) {
    // server 起不来时 runtime 已经构造，必须回收插件/定时器，否则进程悬挂。
    await runtime.dispose();
    throw error;
  }

  process.stdout.write(
    [
      `Warpcode v2 (β2) web server`,
      `工作区：${root}`,
      `监听：${server.url}（仅 loopback，不接受外部网络连接）`,
      `浏览器打开上面的地址即可使用；Ctrl+C 退出。`,
      "",
    ].join("\n"),
  );

  // 监听已就位：启动期信任询问经投影环留存，浏览器连上后由 ring 回放弹出信任卡，
  // 用户应答前 loadAssembly 挂起也没关系——监听 socket 钉住事件循环，进程不会排空。
  // 硬失败（清单语法错误等）loud fail：与即时模式同为 exit 1，只是发生在监听之后。
  void runtime.assembleInitial().catch((error: unknown) => {
    process.stderr.write(
      `初始装配失败：${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  });
  return 0;
}
