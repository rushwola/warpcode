/**
 * postMessage 窄桥的宿主侧路由（β3 spec §7.4，protocol v1）。
 *
 * 与 bridge-protocol.ts 的分工：纯函数模块回答"该不该放行"（白名单、双校验、
 * 属主隔离），本类回答"消息怎么流动"——握手、订阅 fan-out、指令代发、回程配对。
 * 本类框架无关（零 React），DOM 依赖全部走构造参数注入缝：生产接真实 window，
 * node 测试注假窗口即可裸跑，jsdom 不强制 sandbox 语义的隔离事实留给浏览器 dogfood。
 *
 * 生命周期：App 持一个长生命周期实例，iframe 卡片挂载时 register、卸载时 unregister。
 * 安全纪律：
 *   - 未知 source / 未知 frameId / 任何畸形帧一律 warn 后忽略，绝不抛出（流外隔离，
 *     坏消息不能伤进 turn 回路）；
 *   - 代发只走 store 的同一条 carrier，沙箱插件与 REPL 同权，无第二条特权通道；
 *   - 失败回程只带归一化 name/message，不带堆栈与磁盘路径。
 * 注意：本文件注释避免出现裸导入关键字，边界脚本的语句正则会误食注释文本。
 */
import type { ProjectionEvents } from "../../../../../v2/contract/events.js";
import {
  buildCommandResultFrame,
  buildHelloFrame,
  filterEnvelopeForOwner,
  isAllowedBridgeCommand,
  validateInboundFrame,
  type BridgeCommand,
  type UiBridgeOutbound,
} from "./bridge-protocol.js";
import { CLIENT_EVENT_NAMES } from "./contract.js";

/**
 * 经 hello 帧下发给 iframe 的设计令牌白名单：只含视觉变量（颜色/字体/圆角/间距/
 * 状态色），刻意排除 --w-rail-expanded、--w-rail-collapsed、--w-drawer-width、
 * --w-statusbar-height 这类宿主壳体几何量——iframe 拿不到也不该感知宿主布局，
 * 几何量不是"设计令牌"。
 * 名单与 tokens.css 的 :root 变量对齐；新增视觉令牌时把名字加进这里才会下发。
 */
export const BRIDGE_DESIGN_TOKENS = [
  // 表面与描边
  "--w-bg-app",
  "--w-bg-panel",
  "--w-bg-raised",
  "--w-bg-hover",
  "--w-border",
  "--w-border-strong",
  // 文本三级
  "--w-text",
  "--w-text-dim",
  "--w-text-faint",
  // 强调与语义色
  "--w-accent",
  "--w-accent-dim",
  "--w-danger",
  "--w-warning",
  "--w-success",
  "--w-info",
  // turn 状态色（插件面板常需表达同构状态机）
  "--w-turn-idle",
  "--w-turn-running",
  "--w-turn-waiting",
  "--w-turn-aborting",
  "--w-turn-error",
  "--w-turn-done",
  // 连接灯三色
  "--w-conn-open",
  "--w-conn-connecting",
  "--w-conn-closed",
  // 字体阶梯与字体族
  "--w-font-2xs",
  "--w-font-xs",
  "--w-font-sm",
  "--w-font-md",
  "--w-font-lg",
  "--w-font-xl",
  "--w-font-mono",
  "--w-font-sans",
  // 圆角与间距阶梯
  "--w-radius",
  "--w-radius-sm",
  "--w-space-1",
  "--w-space-2",
  "--w-space-3",
  "--w-space-4",
  "--w-space-5",
  "--w-space-6",
] as const;

/** store 侧只需两个能力：事件订阅与白名单指令代发（ClientStore 结构满足本接口）。 */
export interface BridgeStorePort {
  onProjectionEvent<K extends keyof ProjectionEvents>(
    event: K,
    handler: (payload: ProjectionEvents[K]) => void,
  ): () => void;
  sendBridgeCommand(command: BridgeCommand): Promise<void>;
}

/** 宿主窗口的最小结构：只要 message 监听缝，node 测试用假对象替代。 */
export interface BridgeHostWindow {
  addEventListener(
    type: "message",
    listener: (event: BridgeMessageEvent) => void,
  ): void;
  removeEventListener(
    type: "message",
    listener: (event: BridgeMessageEvent) => void,
  ): void;
}

/** MessageEvent 的宿主视角收窄：data 未知、source 以 unknown 做同一引用比较。 */
export interface BridgeMessageEvent {
  data: unknown;
  source: unknown;
}

/** iframe contentWindow 的最小结构：只有 postMessage 一条出站缝。 */
export interface BridgeFrameWindow {
  postMessage(frame: unknown, targetOrigin: string): void;
}

export interface UiBridgeHostOptions {
  /** 生产缺省取全局 window；测试注假宿主窗口。 */
  hostWindow?: BridgeHostWindow;
  /** 设计令牌采集缝；生产从 :root 的 getComputedStyle 读计算值。 */
  collectTokens?: () => Record<string, string>;
  /** 畸形帧告警缝；生产接 console.warn，测试可收集断言。 */
  warn?: (message: string) => void;
}

/** 单个 iframe 的登记项。 */
interface FrameEntry {
  readonly frameId: string;
  readonly plugin: string;
  readonly window: BridgeFrameWindow;
  /** 握手是否完成（hello 已发）；完成前的外发帧进 pending 排队。 */
  ready: boolean;
  /** 握手完成前到达的已校验帧，ready 后按到达序补处理（spec §7.4 规则 1）。 */
  pending: UiBridgeOutbound[];
  /** 该 iframe 订阅的冻结事件名集合（subscribe 帧并集）。 */
  subscriptions: Set<string>;
}

/** 默认令牌采集：读 :root 计算值，空值跳过；计算值恒为字符串，满足 hello 帧约束。 */
function defaultCollectTokens(): Record<string, string> {
  const style = getComputedStyle(document.documentElement);
  const tokens: Record<string, string> = {};
  for (const name of BRIDGE_DESIGN_TOKENS) {
    const value = style.getPropertyValue(name).trim();
    if (value !== "") tokens[name] = value;
  }
  return tokens;
}

/**
 * 失败回程的错误归一化：只保留 name/message 两个字符串字段，
 * 堆栈、磁盘路径等诊断细节不出宿主边界（spec §7.4 规则 4 的错误信封形状）。
 */
function normalizeBridgeError(error: unknown): { name: string; message: string } {
  if (error instanceof Error) {
    return {
      name: typeof error.name === "string" && error.name !== "" ? error.name : "Error",
      message: typeof error.message === "string" && error.message !== ""
        ? error.message
        : "桥指令执行失败",
    };
  }
  return { name: "Error", message: "桥指令执行失败" };
}

export class UiBridgeHost {
  private readonly store: BridgeStorePort;
  private readonly hostWindow: BridgeHostWindow;
  private readonly collectTokens: () => Record<string, string>;
  private readonly warn: (message: string) => void;
  /** frameId → 登记项。 */
  private readonly frames = new Map<string, FrameEntry>();
  /** contentWindow → frameId 反查表：message 事件先按 source 身份定位登记项。 */
  private readonly sources = new Map<BridgeFrameWindow, string>();
  /** 26 个投影事件的 store 订阅取消器，dispose 时统一摘。 */
  private readonly eventDisposers: Array<() => void> = [];
  /** 保存监听器引用，removeEventListener 才能精确摘除。 */
  private readonly messageListener: (event: BridgeMessageEvent) => void;
  private disposed = false;

  constructor(store: BridgeStorePort, options: UiBridgeHostOptions = {}) {
    this.store = store;
    this.hostWindow = options.hostWindow ?? (globalThis.window as BridgeHostWindow);
    this.collectTokens = options.collectTokens ?? defaultCollectTokens;
    this.warn = options.warn ?? ((message) => console.warn(message));

    // 构造期一次订阅全部冻结事件：fan-out 时按各 iframe 的订阅集合过滤。
    // 不在 subscribe 帧到达时动态增减 store 订阅——多 iframe 场景下引用计数徒增
    // 复杂度，而投影帧本就是 store 已有负载，这里的过滤成本只有 Set.has。
    for (const event of CLIENT_EVENT_NAMES) {
      this.eventDisposers.push(
        store.onProjectionEvent(event, (payload) => this.fanOut(event, payload)),
      );
    }

    this.messageListener = (event) => this.handleMessage(event);
    this.hostWindow.addEventListener("message", this.messageListener);
  }

  /**
   * 登记一个 iframe。frameId 由 React 侧按插件名+构件 hash 一代一换生成，
   * 空串身份在协议两侧都是非法的，这里 loud fail（属于宿主编程错误而非外部输入）。
   */
  register(frameId: string, plugin: string, target: BridgeFrameWindow): void {
    if (this.disposed) {
      this.warn("[ui-bridge] 宿主已释放，register 被忽略");
      return;
    }
    if (frameId === "") throw new Error("ui-bridge register 拒绝空 frameId");
    const existing = this.frames.get(frameId);
    if (existing) {
      // 同名重复登记只可能是 React 接线错误：先摘旧身份再覆盖，保证反查表不悬挂。
      this.warn(`[ui-bridge] frameId 重复登记，旧身份被替换：${frameId}`);
      this.sources.delete(existing.window);
    }
    this.frames.set(frameId, {
      frameId,
      plugin,
      window: target,
      ready: false,
      pending: [],
      subscriptions: new Set(),
    });
    this.sources.set(target, frameId);
  }

  /** 摘除登记；摘除后该 source 的任何来帧都落到"未知 source"分支被忽略。 */
  unregister(frameId: string): void {
    const entry = this.frames.get(frameId);
    if (!entry) return;
    this.sources.delete(entry.window);
    this.frames.delete(frameId);
  }

  /** 释放全部订阅与监听；释放后 register 降级为 warn，不再产生任何副作用。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.hostWindow.removeEventListener("message", this.messageListener);
    for (const dispose of this.eventDisposers) dispose();
    this.eventDisposers.length = 0;
    this.frames.clear();
    this.sources.clear();
  }

  /**
   * 宿主 message 总入口：先 source 身份定位，再交给纯函数做 frameId/source 双校验。
   * 任何一步失败都只 warn 不抛——postMessage 监听里抛异常会变成宿主窗口的
   * 未捕获错误，绝不能让一个坏帧打断 turn 回路（流外隔离）。
   */
  private handleMessage(event: BridgeMessageEvent): void {
    const frameId = this.sources.get(event.source as BridgeFrameWindow);
    if (!frameId) {
      // 来自非登记窗口（其他 iframe/标签页/扩展脚本）的消息：身份不明，不看内容直接忽略。
      this.warn("[ui-bridge] 忽略未知 source 的消息");
      return;
    }
    const entry = this.frames.get(frameId);
    if (!entry) return;

    const valid = validateInboundFrame(event.data, {
      frameId,
      source: event.source,
      expectedSource: entry.window,
    });
    if (!valid) {
      this.warn(`[ui-bridge] 插件 "${entry.plugin}" 的帧校验失败，已忽略`);
      return;
    }
    const frame = event.data as UiBridgeOutbound;

    if (!entry.ready && frame.type !== "warpcode:ready") {
      // 握手未完成：只缓存不处理（spec §7.4 规则 1）。postMessage 保证同源同目标
      // 的消息按序到达，ready 正常情况下恒为首帧，队列是防御性设计而非热路径。
      entry.pending.push(frame);
      return;
    }
    this.handleOutbound(entry, frame);
  }

  /** 分发一帧已校验的外发消息（ready/subscribe/command）。 */
  private handleOutbound(entry: FrameEntry, frame: UiBridgeOutbound): void {
    switch (frame.type) {
      case "warpcode:ready":
        this.completeHandshake(entry);
        return;
      case "warpcode:subscribe":
        for (const name of frame.events) entry.subscriptions.add(name);
        return;
      case "warpcode:command":
        // validateInboundFrame 已查过白名单，这里重查一次是为了把 unknown
        // 收窄成 BridgeCommand 类型；纯函数成本可忽略，且多一道纵深防御。
        if (!isAllowedBridgeCommand(frame.command)) {
          this.warn(`[ui-bridge] 插件 "${entry.plugin}" 的指令越权，已忽略`);
          return;
        }
        void this.relayCommand(entry, frame.requestId, frame.command);
        return;
    }
  }

  /** 握手：回 hello（令牌只含字符串），随后按序补处理排队帧。 */
  private completeHandshake(entry: FrameEntry): void {
    entry.ready = true;
    const queued = entry.pending;
    entry.pending = [];
    this.postTo(entry, buildHelloFrame(entry.frameId, entry.plugin, this.collectTokens()));
    for (const frame of queued) this.handleOutbound(entry, frame);
  }

  /**
   * 代发白名单指令并按桥 requestId 配对回程。查询类指令的语义结果（debugResult 等）
   * 本身是投影事件，iframe 经订阅通道收；这里的 command-result 只表达"投递成败"。
   */
  private async relayCommand(
    entry: FrameEntry,
    requestId: string,
    command: BridgeCommand,
  ): Promise<void> {
    try {
      await this.store.sendBridgeCommand(command);
      this.postTo(entry, buildCommandResultFrame(entry.frameId, requestId, { ok: true }));
    } catch (error) {
      this.postTo(
        entry,
        buildCommandResultFrame(entry.frameId, requestId, {
          ok: false,
          error: normalizeBridgeError(error),
        }),
      );
    }
  }

  /** 投影事件 fan-out：按订阅集合过滤，pluginEvent 再过属主隔离。 */
  private fanOut(event: string, payload: unknown): void {
    for (const entry of this.frames.values()) {
      if (!entry.ready || !entry.subscriptions.has(event)) continue;
      if (!filterEnvelopeForOwner(entry.plugin, event, payload)) continue;
      this.postTo(entry, {
        type: "warpcode:event",
        frameId: entry.frameId,
        event,
        payload,
      });
    }
  }

  /**
   * 向 iframe 出站。targetOrigin 只能给 "*"：sandbox 无 allow-same-origin 时
   * iframe 是 opaque origin，宿主无法知道其具体 origin 字符串；安全由 sandbox 属性
   * 与入站侧 source/frameId 双校验承担，而不是 targetOrigin（与模板侧同理由）。
   */
  private postTo(entry: FrameEntry, frame: unknown): void {
    try {
      entry.window.postMessage(frame, "*");
    } catch (error) {
      // iframe 可能已被浏览器卸载（contentWindow 死透）：warn 后继续服务其他 iframe。
      this.warn(
        `[ui-bridge] 向插件 "${entry.plugin}" 出站失败：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
