/**
 * repl-v2：α2 的 headless 交互入口（`warpcode v2`）。
 *
 * 传输中立契约的第一个宿主：经 runtime barrel 拿 carrier，指令用 send 投递、
 * 界面靠订阅投影事件渲染，自身不持有任何内核状态。与 v1 CLI 的关键净新增：
 *   1. turn 运行中 Ctrl+C 走 abortTurn 中断（v1 CLI 无此能力），中断中再按一次退出；
 *   2. 插件信任询问在"装配期"就可能发生（carrier 返回之前），故不经投影回路，
 *      而用 permissionRequester 宿主接缝直连 readline。
 * 边界：本文件只能 import v2/runtime barrel、node 内置与同包 render.js（check-boundaries 规则四）。
 */
import { createInterface } from "node:readline/promises";
import {
  createV2Runtime,
  type PermissionPrompt,
  type PermissionRequester,
  type PermissionResponse,
  type ProjectionEvents,
  type TurnState,
  type V2Runtime,
} from "../../v2/runtime/index.js";
import {
  HELP_TEXT,
  PERMISSION_QUESTION,
  describeError,
  parsePermissionAnswer,
  parseSlashCommand,
  renderEvent,
  type RenderedChunk,
} from "./render.js";

/**
 * readline 直连版权限请求者：启动装配期/运行期 reload 的插件信任，以及工具脉的
 * 工具授权询问都走这里。α3 起 prompt 是判别联合，两类问句共用同一套 y/a/N 键盘协议。
 */
class ReadlinePermissionRequester implements PermissionRequester {
  constructor(private readonly rl: ReturnType<typeof createInterface>) {}

  async request(prompt: PermissionPrompt): Promise<PermissionResponse> {
    // 自己发声而非依赖 permissionRequested 订阅：createV2Runtime 内的 loadAssembly
    // 发生在 carrier 返回之前，那时主循环还没订阅事件，订阅者会漏掉启动期询问。
    if (prompt.kind === "tool_confirm") {
      const riskLabel =
        prompt.risk === "network_or_external" ? "联网/外部状态（每次必问）" : "工作区写入";
      process.stdout.write(
        `\n⚠ 工具授权请求：${prompt.tool}（${riskLabel}）\n  ${prompt.title}\n  ${prompt.detail}\n`,
      );
    } else {
      process.stdout.write(
        `\n⚠ 插件信任请求：${prompt.plugin}（产物 ${prompt.hash.slice(0, 12)}…）\n`,
      );
    }
    // 解析不了就重新问，拒绝替用户做猜测性决策；deny 是回车默认项。
    for (;;) {
      const raw = await this.rl.question(PERMISSION_QUESTION);
      const parsed = parsePermissionAnswer(raw);
      if (parsed) return parsed;
      process.stdout.write("  无法识别，请输入 y（仅本次）/ a（始终）/ N（拒绝）。\n");
    }
  }
}

export interface RunReplV2Options {
  /** 工作区根；缺省 process.cwd()，与组合根默认值对齐。 */
  root?: string;
}

/**
 * REPL 实际订阅渲染的投影事件（精选名单，不是全量目录——观控七事件与 userMessageStarted
 * 都刻意不订阅）：permissionRequested 由 ReadlinePermissionRequester 独占发声；
 * userMessageStarted 服务 web 环回放，readline 已在输入时原生回显用户原文，订阅即重复。
 */
const RENDERED_EVENTS = [
  "turnStarted",
  "statusChanged",
  "textDelta",
  "usage",
  "turnComplete",
  "turnAborted",
  "turnError",
  // α3 工具脉：工具调用起止各一行（▶/✓/✗），与权限问句、消息轨正文分层呈现。
  "toolCallStarted",
  "toolCallFinished",
  "pluginLoaded",
  "pluginUnloaded",
  "pluginLoadError",
  "pluginTrustDenied",
  "pluginList",
  "configChanged",
  "configResult",
] as const satisfies readonly (keyof ProjectionEvents)[];

/**
 * 启动 headless REPL，返回进程退出码（正常退出 0；启动期异常向上抛，由 main 兜底转 1）。
 */
export async function runReplV2(options: RunReplV2Options = {}): Promise<number> {
  const root = options.root ?? process.cwd();
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  // 关闭信号：EOF/Ctrl+D/SIGINT 退出都汇聚到这个 controller，
  // 用它 abort 挂起的 rl.question——Node 的 question 在 close/EOF 下不会 settle，只认 AbortSignal。
  const shutdown = new AbortController();
  rl.on("close", () => shutdown.abort());

  const runtime: V2Runtime = await createV2Runtime({
    root,
    permissionRequester: new ReadlinePermissionRequester(rl),
  });
  const { carrier } = runtime;

  // 当前 turn 状态机镜像：只订阅不推导，真相源是 turnRunner 的 statusChanged 事件。
  let turnState: TurnState = "idle";
  // 行脏标记：流式 textDelta 不带换行，后续整行输出前要补一个换行防粘连。
  let lineDirty = false;

  function emit(chunk: RenderedChunk): void {
    if (chunk.trailingNewline && lineDirty) {
      process.stdout.write("\n");
      lineDirty = false;
    }
    process.stdout.write(chunk.text + (chunk.trailingNewline ? "\n" : ""));
    lineDirty = !chunk.trailingNewline;
  }

  for (const name of RENDERED_EVENTS) {
    carrier.on(name, (payload: ProjectionEvents[typeof name]) => {
      if (name === "statusChanged") {
        turnState = (payload as { state: TurnState }).state;
      }
      for (const chunk of renderEvent(name, payload)) emit(chunk);
    });
  }

  // SIGINT 三段语义：运行中→中断 turn；中断中→升级为退出；空闲→退出。
  rl.on("SIGINT", () => {
    if (turnState === "running") {
      carrier
        .send({ kind: "abortTurn" })
        .catch((error: unknown) => emit({ text: `✗ 中断失败：${describeError(error)}`, trailingNewline: true }));
      return;
    }
    // aborting 与 idle 等状态都走退出：abort 挂起的 question，主循环捕获后收口。
    shutdown.abort();
  });

  process.stdout.write(
    `Warpcode v2 (β3) headless REPL\n工作区：${root}\n输入 /help 查看命令，/exit 或 Ctrl+D 退出。\n`,
  );

  let requestSeq = 0;
  try {
    while (!shutdown.signal.aborted) {
      let input: string;
      try {
        input = await rl.question("\n> ", { signal: shutdown.signal });
      } catch (error) {
        // AbortError 是唯一预期的打断原因（EOF/SIGINT 退出），其余异常不该被静默吞掉。
        if (shutdown.signal.aborted) break;
        throw error;
      }

      const trimmed = input.trim();
      if (!trimmed) continue;

      const slash = parseSlashCommand(trimmed);
      if (slash === null) {
        // 普通消息：turn 互斥拒绝等错误经 rejection 透出，渲染后继续主循环，不退出进程。
        try {
          await carrier.send({ kind: "sendUserMessage", text: trimmed });
        } catch (error) {
          emit({ text: `✗ ${describeError(error)}`, trailingNewline: true });
        }
        continue;
      }

      switch (slash.kind) {
        case "help":
          process.stdout.write(`${HELP_TEXT}\n`);
          break;
        case "exit":
          shutdown.abort();
          break;
        case "pluginsList":
          await carrier.send({ kind: "pluginsList", requestId: `cli-${++requestSeq}` });
          break;
        case "pluginsReload":
          try {
            await carrier.send({ kind: "pluginsReload", name: slash.name });
          } catch (error) {
            emit({ text: `✗ reload 失败：${describeError(error)}`, trailingNewline: true });
          }
          break;
        // β3：mount/unmount 与 reload 同型——失败只渲染不退出，成功效果由
        // pluginLoaded/pluginUnloaded 投影事件发声，指令本身没有专门回程事件。
        case "pluginsMount":
          try {
            await carrier.send({ kind: "pluginsMount", name: slash.name });
          } catch (error) {
            emit({ text: `✗ mount 失败：${describeError(error)}`, trailingNewline: true });
          }
          break;
        case "pluginsUnmount":
          try {
            await carrier.send({ kind: "pluginsUnmount", name: slash.name });
          } catch (error) {
            emit({ text: `✗ unmount 失败：${describeError(error)}`, trailingNewline: true });
          }
          break;
        // β4.0：登记动作走与工作室相同的 runtime 指令。
        case "pluginsJoin":
          try {
            await carrier.send({ kind: "pluginsJoin", name: slash.name });
            emit({ text: `✓ 已把 ${slash.name} 加入装配清单（未挂载，需要再 mount）`, trailingNewline: true });
          } catch (error) {
            emit({ text: `✗ join 失败：${describeError(error)}`, trailingNewline: true });
          }
          break;
        case "pluginsLeave":
          try {
            await carrier.send({ kind: "pluginsLeave", name: slash.name });
            emit({ text: `✓ 已把 ${slash.name} 移出清单（磁盘文件保留）`, trailingNewline: true });
          } catch (error) {
            emit({ text: `✗ leave 失败：${describeError(error)}`, trailingNewline: true });
          }
          break;
        case "assemblyValidate":
          // 权威跨引用校验在 assemblySave 内由 loader.validateProspective 执行，
          // 拒绝时回带 JSON path；REPL 无 loader 直引，这里说明入口而非伪造结果。
          emit({
            text: "bindings 的权威校验在画布保存（assemblySave）时执行；坏接线会整单拒绝并回带 bindings[i].字段 路径。",
            trailingNewline: true,
          });
          break;
        case "assemblyTemplates":
          emit({ text: "可用模板：empty（空装配）/ builtin-body（内置七件套）", trailingNewline: true });
          break;
        case "assemblyApply":
          try {
            await carrier.send({ kind: "assemblyTemplateApply", template: slash.template });
            emit({ text: `✓ 已应用模板 ${slash.template} 并全量重装载`, trailingNewline: true });
          } catch (error) {
            emit({ text: `✗ apply 失败：${describeError(error)}`, trailingNewline: true });
          }
          break;
        case "usageError":
          process.stdout.write(`${slash.message}\n`);
          break;
        case "unknown":
          process.stdout.write(`未知命令：${slash.raw}（/help 查看可用命令）\n`);
          break;
      }
    }
  } finally {
    // 关闭序列：先逆序卸载全部插件（在飞 turn 会等 flight 排空），再放掉 readline。
    await runtime.dispose();
    rl.close();
  }
  return 0;
}
