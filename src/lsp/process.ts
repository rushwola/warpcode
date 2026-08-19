/**
 * LSP 子进程 spawn 辅助。
 *
 * 这里有意不直接复用 ShellProvider：ShellProvider 是"执行一条命令字符串并收集输出"
 * 的一次性模型，而 LSP 需要长连接的双向 stdio。但安全准则与 mcp/transport/stdio.ts
 * 一致：env 白名单（不泄漏 WARPCODE_* 密钥）、shell:false（不经 shell 解释防注入）、
 * detached 进程组以便整树终止、stderr 被持续消费避免 server 挂起。
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

/** SIGTERM 后等待优雅退出的宽限。 */
const CLOSE_GRACE_MS = 2000;

/**
 * 看门狗 supervisor 源码（POSIX only）。
 *
 * 解决的问题：VSCode 被强杀/崩溃/关机时，扩展的 `deactivate()` 不会执行，而 LSP server
 * 是以 `detached:true`（自成进程组）启动的——父进程一死它们被 reparent 到 launchd/init，
 * 没人收尸，就变成常驻孤儿进程（npx 拉起的 typescript-language-server 等尤其如此）。
 *
 * 做法：POSIX 下不直接 spawn 真实 server，而是 spawn 这个极简 Node 脚本。它：
 *   1. 自己作为进程组 leader（宿主对它的 pid 用负 PID 即可整树清理，与原来无差别）；
 *   2. 把真实 server 以 stdio:"inherit" 拉起，server 留在本组，stdio 零拷贝透传给宿主；
 *   3. 每秒比较 process.ppid 与启动时记录的宿主 PID——宿主一旦死亡，本脚本被 reparent，
 *      PPID 改变（通常变成 1 / subreaper），立刻 SIGTERM 整组，2s 后 SIGKILL 兜底。
 *
 * 这样即便 deactivate 没机会跑，server 进程树也会在 ~1s 内自行了断，不留孤儿。
 * Windows 不走这条路（靠 taskkill /T，父进程崩溃的孤儿问题是另一套 Job 对象机制，暂不覆盖）。
 *
 * 注意：脚本经 `node -e <source>` 运行、shell:false，argv 原样传递无注入面；env 由宿主
 * 白名单构造后继承，server 拿到的就是经过脱敏的环境。
 */
const SUPERVISOR_SOURCE = `
const { spawn } = require("child_process");
// 宿主以 \`node -e <本脚本> <parentPid> <cmd> <args...>\` 启动。Node 会吞掉 "-e" 及其
// 后的 "--" 分隔符，所以 argv[0] 是 node 路径、argv[1] 起就是我们追加的参数。
const parentPid = Number(process.argv[1]);
const cmd = process.argv[2];
const cmdArgs = process.argv.slice(3);
const NL = String.fromCharCode(10);

// 真实 language server：继承本 supervisor 的 stdio（即宿主建立的 LSP 管道），不另设
// detached，使其留在本 supervisor 的进程组里——宿主用负 PID 一次就能清理整棵树。
const child = spawn(cmd, cmdArgs, {
  stdio: ["inherit", "inherit", "inherit"],
  env: process.env,
  windowsHide: true,
});

let killing = false;
function killGroup(sig) {
  try { process.kill(-process.pid, sig); } catch (e) { /* 组内进程已退出，忽略 */ }
}
function shutdown() {
  if (killing) return;
  killing = true;
  // 先忽略自身的 SIGTERM：向整组发信号时不会立刻自杀，留出宽限去 SIGKILL 钉子户。
  process.on("SIGTERM", function () {});
  killGroup("SIGTERM");
  setTimeout(function () { killGroup("SIGKILL"); process.exit(1); }, 2000).unref();
}

// 真实 server 退出 → 同步退出码。关闭路径下若子进程已走就立刻退出，不必等满 2s。
child.on("exit", function (code, signal) {
  if (killing) { process.exit(0); return; }
  process.exit(code == null ? (signal ? 1 : 0) : code);
});
// 命令不存在等 spawn 错误：打一行到 stderr（宿主会收进 Output 面板），以 127 退出。
child.on("error", function (e) {
  try { process.stderr.write("[lsp-supervisor] " + (e && e.message ? e.message : String(e)) + NL); } catch (_) {}
  if (!killing) process.exit(127);
});

// 看门狗：宿主被强杀/崩溃时 PPID 会改变（reparent 到 launchd/init/subreaper）。
// 每秒轮询，发现即收尸整组。unref 让它不单独维持事件循环。
setInterval(function () {
  if (process.ppid !== parentPid) shutdown();
}, 1000).unref();

// 宿主正常关闭时会发 SIGTERM/SIGINT 给本组，这里转发成整树收尸。
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
`;

/**
 * 保留的 stderr 尾部字符数上限。server 启动失败/崩溃时，真正的原因通常打印在 stderr
 * 上（如 "Cannot find module typescript"、端口占用、配置解析错误）。不设上限会让一个
 * 狂刷日志的 server 撑爆内存，因此只保留最后 4KB 左右，足够容纳一条致命错误堆栈。
 */
const STDERR_TAIL_CHARS = 4096;

/** 透传给 LSP 子进程的最小基线环境（server 声明的 env 叠加其上）。 */
const BASE_ENV = [
  "PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE",
  "TERM", "TZ", "APPDATA", "LOCALAPPDATA", "USERPROFILE",
];

export type SpawnedServer = {
  child: ChildProcessWithoutNullStreams;
  /** 进程成功 spawn（收到 spawn 事件）后 resolve；ENOENT 等错误则 reject。 */
  whenSpawned: Promise<void>;
  /** 终止整棵进程树（SIGTERM → 宽限 → SIGKILL）。 */
  terminate(): Promise<void>;
  /**
   * 读取截至目前的 stderr 尾部（最多 STDERR_TAIL_CHARS 字符）。
   * server 启动失败/崩溃时用它拼出可定位问题的错误上下文；即便没开 WARPCODE_DEBUG
   * 也会保留这份尾部（开 debug 时额外镜像到宿主 stderr）。
   */
  stderrTail(): string;
};

export function spawnLspServer(opts: {
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd: string;
  /**
   * 是否经 shell 启动。默认 false（直接 exec，防注入）。Windows 上解析到的
   * node_modules/.bin/*.cmd shim 必须经 shell 运行，由 resolver 置 true；此时
   * command 是我们自己解析出的绝对路径、args 是固定字面量，无注入面。
   */
  shell?: boolean;
  /**
   * 可选：stderr 每行实时回调。宿主（VSCode）用它把完整 server 日志写进持久 Output
   * channel，启动失败时用户能看到完整原因，而不是只靠 4KB 尾部。不传则仍保留尾部+debug 镜像。
   */
  onStderr?: (line: string) => void;
}): SpawnedServer {
  const childEnv: NodeJS.ProcessEnv = {};
  for (const key of BASE_ENV) {
    if (process.env[key] !== undefined) childEnv[key] = process.env[key];
  }
  Object.assign(childEnv, opts.env ?? {});

  // 实际要执行的命令/参数（POSIX 下会被看门狗 supervisor 包一层，见下）。
  let command = opts.command;
  let args = opts.args;
  let shell = opts.shell ?? false;
  let detached = process.platform !== "win32";

  // POSIX：用本仓库自带的极简 Node supervisor 包住真实 server。supervisor 自成进程组，
  // 宿主对它的 pid 用负 PID 仍可整树清理（与直接 spawn 行为一致）；同时它轮询父 PID，
  // 宿主被强杀/崩溃（deactivate 没机会执行）时自动收尸整组，杜绝 detached 孤儿进程。
  // supervisor 以 stdio:"inherit" 透传 server 的三个管道，jsonrpc 协议零拷贝、无感。
  // shell:true 只在 Windows 的 .cmd shim 场景出现，因此 POSIX 这里恒为 shell:false。
  if (process.platform !== "win32") {
    args = ["-e", SUPERVISOR_SOURCE, String(process.pid), command, ...args];
    command = process.execPath;
    shell = false;
    // VSCode 扩展宿主里 process.execPath 是 Electron 而非 node：直接 `Electron -e <脚本>`
    // 会把 Electron 当浏览器启动（crashpad/GPU 报错后立刻崩溃），supervisor 根本跑不起来。
    // ELECTRON_RUN_AS_NODE=1 让 Electron 以纯 node 模式执行；对真 node 无副作用，故无条件设。
    // supervisor 再以 stdio:inherit 拉起真实 server 时会把本变量一并继承下去，同样无害。
    childEnv.ELECTRON_RUN_AS_NODE = "1";
  }

  // detached:true 让子进程自成进程组，关闭时可用负 PID 整组清理（npx 派生出的真实
  // language server 不会变孤儿）。默认 shell:false 直接 exec，参数原样传递无注入风险；
  // 仅 Windows 上解析到 .cmd shim 时 shell:true（command 是自解析绝对路径、args 固定）。
  const child = spawn(command, args, {
    cwd: opts.cwd,
    env: childEnv,
    shell,
    detached,
    windowsHide: true,
  });

  // 关键：stderr 必须被消费，否则缓冲区写满后 server 会阻塞挂起（primer 坑 #3）。
  // 内容只进 debug 日志，不回灌协议流（防 prompt injection）；同时保留最后一段尾部，
  // 供启动失败/崩溃时给出可定位的错误上下文（见 SpawnedServer.stderrTail）。
  child.stderr.setEncoding("utf8");
  let stderrTail = "";
  // 逐行缓冲：server 日志可能分片到达，攒到换行再整行回调 onStderr。
  let lineBuffer = "";
  child.stderr.on("data", (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
    if (process.env.WARPCODE_DEBUG === "1") {
      process.stderr.write(`[lsp:${opts.command}] ${chunk}`);
    }
    if (opts.onStderr) {
      lineBuffer += chunk;
      const lines = lineBuffer.split("\n");
      lineBuffer = lines.pop() ?? "";
      for (const line of lines) opts.onStderr(line);
    }
  });

  // server 崩溃/被终止时，stdin/stdout 可能在 jsonrpc 仍有 in-flight 写入时销毁，
  // 产生 EPIPE/WRITE_AFTER_END。这些是预期的关闭竞态，挂 error 监听避免变成
  // uncaught/unhandledRejection（真正的进程错误已由 child.on("error") 上报）。
  child.stdin.on("error", () => {});
  child.stdout.on("error", () => {});
  child.stderr.on("error", () => {});

  // spawn 是异步的：command 不存在时 ENOENT 通过 child.on("error") 上报，但此时
  // child.stdin/stdout 可能尚未就绪。暴露一个 promise，让上层在创建 jsonrpc 连接前
  // 先确认进程真正启动，避免在已出错的流上建立连接产生 unhandled rejection。
  let spawned!: () => void;
  let failed!: (error: Error) => void;
  const whenSpawned = new Promise<void>((resolve, reject) => {
    spawned = resolve;
    failed = reject;
  });
  child.once("spawn", spawned);
  child.once("error", (error) => failed(error));
  // 进程结束时把没攒到换行的最后半行日志也冲刷出去（致命错误常无尾换行）。
  child.once("exit", () => {
    if (opts.onStderr && lineBuffer.length > 0) {
      opts.onStderr(lineBuffer);
      lineBuffer = "";
    }
  });

  return {
    child,
    whenSpawned,
    terminate: () => terminateProcessTree(child),
    stderrTail: () => stderrTail,
  };
}

/** SIGTERM 整组 → 宽限 → SIGKILL，POSIX 用负 PID，Windows 用 taskkill。 */
function terminateProcessTree(child: ChildProcessWithoutNullStreams): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const pid = child.pid;
    if (pid === undefined) {
      child.kill();
      resolve();
      return;
    }

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    child.once("exit", finish);
    killTree(pid, "SIGTERM");

    setTimeout(() => {
      if (!settled) {
        killTree(pid, "SIGKILL");
        setTimeout(finish, 200).unref?.();
      }
    }, CLOSE_GRACE_MS).unref?.();
  });
}

function killTree(pid: number, signal: NodeJS.Signals): void {
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
    } catch {
      /* best effort */
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // 进程已退出，忽略。
    }
  }
}
