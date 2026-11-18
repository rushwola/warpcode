/**
 * repl-v2 的纯函数展示层：投影事件 → 终端文本、斜杠命令解析、权限应答解析。
 *
 * 全部函数无 IO、无 runtime 依赖，唯一的 import 是 type-only 的事件表类型，
 * 因此可以在 vitest 里无 readline、无进程地穷举断言。repl.ts 只负责把这里
 * 产出的文本块写进 stdout，交互逻辑与渲染逻辑分两个文件、两层测试成本。
 */
import type { PermissionResponse, ProjectionEvents } from "../../v2/runtime/index.js";

/**
 * 一个渲染产物。textDelta 类流式事件不能带换行（否则模型输出被逐片切断），
 * 故每个文本块显式声明尾部是否补 "\n"，由 repl.ts 统一拼接写出。
 */
export interface RenderedChunk {
  text: string;
  /** true 表示整行输出后补换行；false 表示流式片段，保持光标在行内。 */
  trailingNewline: boolean;
}

/** 整行文本块的便捷构造。 */
function line(text: string): RenderedChunk {
  return { text, trailingNewline: true };
}

/** 把未知 payload 宽化成记录形态：入口边界对畸形数据保持容忍，不因为一个坏事件炸掉 REPL。 */
function asRecord(payload: unknown): Record<string, unknown> {
  return payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

/**
 * 未知错误的文本化。三种入参形态：
 * - Error 实例（in-process 历史路径/单测直传）取 message；
 * - β2 起 turnError 投影载荷是归一化后的 {name,message} 普通对象（要过 WS 导线），
 *   识别 message 字符串字段，避免 String(object) 退化成 "[object Object]"；
 * - 其余退回 String()。
 */
export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return String(error);
}

/**
 * 投影事件 → 文本块数组（允许返回空数组，表示该事件在终端不发声）。
 *
 * 收窄方式刻意不用判别联合：这里是 UI 边界，payload 经 asRecord 宽化读取，
 * 既挡住畸形数据，又让事件表演进（新增事件）时 default 分支自然静默，不产生编译破坏。
 */
export function renderEvent(
  event: keyof ProjectionEvents | string,
  payload: unknown,
): RenderedChunk[] {
  const p = asRecord(payload);

  switch (event) {
    case "turnStarted":
      return [line(`── ${asString(p.turnId)} ──`)];

    case "toolCallStarted":
      // 工具开始：三角标记 + 工具名，单行让多工具 turn 的调用节奏可被肉眼追踪。
      // 不展示入参——确认问句（permissionRequested）已展示过命令/入参，避免重复刷屏。
      return [line(`▶ ${asString(p.name)}`)];

    case "toolCallFinished": {
      // 成功 ✓ / 失败 ✗；括号内是折回正文规模（record 段按 content.length 计量，
      // 不依赖 Buffer，故语义是字符长度而非严格字节数），让用户对输出大小有直观感知。
      // 载荷刻意不带正文，正文只进消息轨（sessions 桶）。
      const mark = p.isError === true ? "✗" : "✓";
      return [line(`${mark} ${asString(p.name)}（${asNumber(p.outputBytes)} bytes）`)];
    }

    case "textDelta":
      // 流式片段：不补换行，多个分片在同一行拼成完整模型输出。
      return [{ text: asString(p.text), trailingNewline: false }];

    case "usage": {
      const usage = asRecord(p.usage);
      return [
        line(
          `  token 用量：输入 ${asNumber(usage.inputTokens)} / 输出 ${asNumber(
            usage.outputTokens,
          )} / 合计 ${asNumber(usage.totalTokens)}`,
        ),
      ];
    }

    case "turnComplete": {
      const reason = p.reason === "step-limit" ? "（达到步数上限，harness 截断）" : "";
      return [line(`✓ ${asString(p.turnId)} 完成${reason}`)];
    }

    case "turnAborted":
      return [line(`⊘ ${asString(p.turnId)} 已中断`)];

    case "turnError":
      return [line(`✗ ${asString(p.turnId)} 出错：${describeError(p.error)}`)];

    case "statusChanged": {
      // running/done/waiting_permission 等常态已有专门事件发声（询问态由
      // permissionRequested 发声），这里只提示中断进行中，避免重复噪音。
      if (p.state === "aborting") return [line("⏳ 正在中断当前 turn…")];
      return [];
    }

    case "permissionRequested": {
      // α3 判别联合：工具确认与插件信任共用事件名，按 kind 分支渲染。
      // 应答解析仍走 parsePermissionAnswer（y/a/N），两类问句的键盘协议完全一致。
      if (p.kind === "tool_confirm") {
        const riskLabel =
          p.risk === "network_or_external" ? "联网/外部状态（每次必问）" : "工作区写入";
        return [
          line(
            `⚠ 工具授权请求：${asString(p.tool)}（${riskLabel}，请求 ${asString(p.requestId)}）`,
          ),
          line(`  ${asString(p.title)}`),
          // detail 可能是完整命令或入参 JSON，单独成行保留可读性。
          line(`  ${asString(p.detail)}`),
        ];
      }
      return [
        line(
          `⚠ 插件信任请求：${asString(p.plugin)}（产物 ${asString(p.hash).slice(0, 12)}…，` +
            `请求 ${asString(p.requestId)}）`,
        ),
      ];
    }

    case "pluginLoaded":
      return [line(`✓ 已装载插件 ${asString(p.name)}（${asString(p.ref)}）`)];

    case "pluginUnloaded":
      return [line(`⊘ 已卸载插件 ${asString(p.name)}`)];

    case "pluginLoadError":
      return [
        line(
          `✗ 插件装载失败${p.name ? `（${asString(p.name)}）` : ""}：${asString(p.message)}`,
        ),
      ];

    case "pluginTrustDenied":
      return [
        line(`⊘ 拒绝信任${p.name ? `（${asString(p.name)}）` : ""}：${asString(p.message)}`),
      ];

    case "pluginList": {
      const plugins = Array.isArray(p.plugins) ? p.plugins : [];
      const header = `插件清单（请求 ${asString(p.requestId)}，共 ${plugins.length} 个，装载序）：`;
      const rows = plugins.map((raw) => {
        const info = asRecord(raw);
        const effects = Array.isArray(info.effects) ? info.effects.length : 0;
        return line(`  - ${asString(info.name)}（${effects} 项托管资源）`);
      });
      return [line(header), ...rows];
    }

    case "configChanged":
      return [line(`• 配置变更：namespace=${asString(p.namespace)}`)];

    case "configResult": {
      const values = asRecord(p.values);
      const entries = Object.entries(values);
      const header = line(`配置查询结果（请求 ${asString(p.requestId)}）：`);
      if (entries.length === 0) return [header, line("  （空）")];
      return [header, ...entries.map(([key, value]) => line(`  ${key} = ${JSON.stringify(value)}`))];
    }

    default:
      // 前向兼容：β2 事件目录定稿后新增的事件到达旧 REPL 时静默跳过，而不是刷屏或报错。
      // userMessageStarted 是刻意的静默成员（REPL 订阅名单 RENDERED_EVENTS 根本不含它，
      // 这里是双保险）：readline 已在输入时原生回显用户原文，再渲染会双显；该帧的消费者
      // 是 web 客户端的环回放（刷新重建用户气泡）。
      return [];
  }
}

/** 斜杠命令的解析结果（null 表示这不是斜杠命令，按普通用户消息处理）。 */
export type SlashCommand =
  | { kind: "help" }
  | { kind: "exit" }
  | { kind: "pluginsList" }
  | { kind: "pluginsReload"; name: string }
  // β3：mount/unmount 与浏览器工作室走同一份 runtime 指令，REPL 是无 UI 对等通道。
  | { kind: "pluginsMount"; name: string }
  | { kind: "pluginsUnmount"; name: string }
  // β4.0：创作/编排分离的登记动作。
  | { kind: "pluginsJoin"; name: string }
  | { kind: "pluginsLeave"; name: string }
  // β4：装配清单校验与模板。
  | { kind: "assemblyValidate" }
  | { kind: "assemblyTemplates" }
  | { kind: "assemblyApply"; template: string }
  | { kind: "usageError"; message: string }
  | { kind: "unknown"; raw: string };

const PLUGINS_USAGE =
  "用法：/plugins list | reload <name> | mount <name> | unmount <name> | join <name> | leave <name>";
const ASSEMBLY_USAGE = "用法：/assembly validate | templates | apply <empty|builtin-body>";

/**
 * 解析斜杠输入。命令大小写不敏感，参数大小写保留（插件名可能含大小写）。
 * 空串与不以 / 开头的输入返回 null，由主循环当作消息发给 turnRunner。
 */
export function parseSlashCommand(input: string): SlashCommand | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) return null;

  const parts = trimmed.split(/\s+/);
  const head = parts[0].toLowerCase();

  switch (head) {
    case "/help":
    case "/?":
      return { kind: "help" };

    case "/exit":
    case "/quit":
      return { kind: "exit" };

    case "/plugins": {
      const sub = (parts[1] ?? "list").toLowerCase();
      if (sub === "list") return { kind: "pluginsList" };
      // 带名子命令同构：缺名一律回用法串，不猜插件名。
      const named = ["reload", "mount", "unmount", "join", "leave"];
      if (named.includes(sub)) {
        const name = parts[2];
        if (!name) return { kind: "usageError", message: PLUGINS_USAGE };
        const kind = `plugins${sub[0].toUpperCase()}${sub.slice(1)}` as
          | "pluginsReload"
          | "pluginsMount"
          | "pluginsUnmount"
          | "pluginsJoin"
          | "pluginsLeave";
        return { kind, name };
      }
      return { kind: "usageError", message: PLUGINS_USAGE };
    }

    case "/assembly": {
      const sub = (parts[1] ?? "").toLowerCase();
      if (sub === "validate") return { kind: "assemblyValidate" };
      if (sub === "templates") return { kind: "assemblyTemplates" };
      if (sub === "apply") {
        const template = parts[2];
        if (template !== "empty" && template !== "builtin-body") {
          return { kind: "usageError", message: ASSEMBLY_USAGE };
        }
        return { kind: "assemblyApply", template };
      }
      return { kind: "usageError", message: ASSEMBLY_USAGE };
    }

    default:
      return { kind: "unknown", raw: trimmed };
  }
}

/** 权限问句文本（ReadlinePermissionRequester 与测试共用，保证提示语单点维护）。 */
export const PERMISSION_QUESTION =
  "  允许执行？[y] 仅本次 / [a] 始终信任 / [N] 拒绝（直接回车等同 N）：";

/**
 * 解析权限应答。回车默认 deny（大写 N 约定）；无法识别返回 undefined，
 * 由询问方重新发问，不替用户做猜测性决策。
 */
export function parsePermissionAnswer(input: string): PermissionResponse | undefined {
  const value = input.trim().toLowerCase();
  if (value === "" || value === "n" || value === "no") return "deny";
  if (value === "y" || value === "yes") return "allow-once";
  if (value === "a" || value === "always") return "allow-always";
  return undefined;
}

/** /help 输出与启动横幅的帮助正文。 */
export const HELP_TEXT = `可用命令：
  直接输入文字           发送消息，开始一个 turn
  /plugins list          列出当前已装载插件
  /plugins reload <n>    热重载指定插件（产物变化会重新询问信任）
  /plugins mount <n>     装载装配清单中登记但未挂载的插件（浏览器工作室同指令的 REPL 对等）
  /plugins unmount <n>   卸载插件（登记保留，可再次 mount）
  /plugins join <n>      把磁盘草稿登记进 assembly.jsonc（β4，不自动挂载）
  /plugins leave <n>     移出清单但保留磁盘文件（β4）
  /assembly validate     校验 bindings 跨引用（β4）
  /assembly templates    列出装配模板（β4）
  /assembly apply <id>   应用模板 empty|builtin-body（破坏性，整体替换）
  /help                  显示本帮助
  /exit                  退出（也可 Ctrl+D）
中断：turn 运行中 Ctrl+C 中断当前 turn；中断中再按一次 Ctrl+C 退出。`;
