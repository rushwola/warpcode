/**
 * ClientStore：把 HttpWsCarrier 的帧流折叠成单一 ClientState 的外部 store（β2 M3）。
 *
 * 分层纪律：
 * - 机制在 carrier（fetch/WebSocket/seq/重连原语），策略在 store（去重闸门、挂载次序、
 *   快照重建、指令封装），渲染在组件——三者各自可独立测试；
 * - store 不依赖 React：useSyncExternalStore 的适配在 hooks.ts，本文件 node 可裸跑；
 *   （注意：本文件注释避免出现裸导入关键字，边界脚本的语句正则会从注释文本吃到后续字符串）
 * - 对 carrier 的依赖收敛到 StoreCarrier 窄接口，测试注假实现即可，不开真 socket。
 *
 * 挂载次序（spec §8.2，消除事件盲区）：
 *   构造（不自动连）→ open() 开事件流 → 等 _hello 协议起跑线 → debugQuery 三连快照。
 * 快照请求虽走 HTTP，但 202 只代表投递，配对的 debugResult 是投影总线事件、只走 WS 下行，
 * 因此连接必须先于快照，否则等待者永远等不到回程而自死锁（dogfood 实测事故，见 store 测试）。
 * 事件盲区由三层共同消除：首连 since=0 服务端全量环回放 → hello 后快照按查询时点取当前态 →
 * 重连重叠帧由 seq 闸门去重，环滚出造成的缺口由 _gap → 快照重建兜底。
 */
import type { RuntimeCommand, PermissionResponse } from "../../../../../v2/contract/commands.js";
import type { ProjectionEvents } from "../../../../../v2/contract/events.js";
import type { ControlFrame, CarrierConnectionStatus } from "../../lib/carrier-http-ws.js";
import { HttpWsCarrier } from "../../lib/carrier-http-ws.js";
import {
  INITIAL_STATE,
  type ClientAction,
  type ClientState,
  type ViewState,
} from "./state.js";
import { reduce } from "./reducer.js";
import { backoffDelayMs } from "./reconnect.js";
import type { DebugSnapshot, HelloPayload } from "./contract.js";

/** store 眼中的载体：只列折叠与挂载真正用到的成员，假载体实现这个结构即可注入。 */
export interface StoreCarrier {
  send(command: RuntimeCommand): Promise<void>;
  on<K extends keyof ProjectionEvents>(
    event: K,
    handler: (payload: ProjectionEvents[K]) => void,
  ): () => void;
  onBusinessFrame(
    handler: (frame: { seq: number; event: string; payload: unknown }) => void,
  ): () => void;
  onControlFrame(handler: (frame: ControlFrame) => void): () => void;
  onStatusChange(handler: (status: CarrierConnectionStatus) => void): () => void;
  open(): Promise<void>;
  reconnect(since?: number): Promise<void>;
  close(): void;
  readonly seq: number;
}

export interface ClientStoreOptions {
  /** 初始视图三态（localStorage 恢复值）；缺省走 INITIAL_STATE.view。 */
  initialView?: ViewState;
}

/** 默认工厂：手动连接模式的真载体 + store；测试与自定义接线可直接 new ClientStore(fake)。 */
export function createClientStore(
  baseUrl: string,
  options: ClientStoreOptions = {},
): ClientStore {
  const carrier = new HttpWsCarrier(baseUrl, { manualConnect: true });
  return new ClientStore(carrier, options);
}

export class ClientStore {
  private state: ClientState;
  private readonly listeners = new Set<() => void>();
  private readonly carrier: StoreCarrier;
  private readonly disposers: Array<() => void> = [];
  /** debugResult 配对等待者：requestId → resolve（HTTP 202 晚于 dispatch，订阅必须先挂）。 */
  private readonly debugWaiters = new Map<string, (data: unknown) => void>();
  private localCounter = 0;
  private requestCounter = 0;
  private disposed = false;
  // ── 自动重连（M4）：策略在本层，carrier 只提供 reconnect 原语 ──
  /** 连续失败的重连次数；连接恢复 open 后归零。 */
  private reconnectAttempts = 0;
  /** 退避定时器句柄（浏览器返回 number，Node 返回 Timeout，统一用 ReturnType 收纳）。 */
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  /** 调度去重标志：closed 可能与 reconnect rejection 同时到达，只允许一个在飞定时器。 */
  private reconnectScheduled = false;

  constructor(carrier: StoreCarrier, options: ClientStoreOptions = {}) {
    this.carrier = carrier;
    this.state = options.initialView
      ? { ...INITIAL_STATE, view: options.initialView }
      : INITIAL_STATE;

    // 帧流：seq 闸门在 dispatch 之前，重连重叠/重传帧不二次折叠。
    this.disposers.push(
      carrier.onBusinessFrame((frame) => {
        if (frame.seq > 0 && frame.seq <= this.state.lastSeq) return;
        // 帧到达时刻盖戳：消息 createdAt 的唯一时钟来源，reducer 不自行读时钟。
        this.dispatch({
          type: "frame",
          seq: frame.seq,
          event: frame.event,
          payload: frame.payload,
          receivedAt: Date.now(),
        });
      }),
    );
    // 控制通道：_hello 落快照可用性，_gap 立即触发快照重建。
    this.disposers.push(
      carrier.onControlFrame((frame) => {
        if (frame.event === "_hello") {
          this.dispatch({ type: "hello", payload: frame.payload as HelloPayload });
        } else if (frame.event === "_gap") {
          this.dispatch({ type: "gap" });
          void this.rebuildAfterGap();
        }
      }),
    );
    this.disposers.push(
      carrier.onStatusChange((status) => {
        this.dispatch({ type: "connection", status });
        if (status === "open") {
          // 传输层恢复：退避计数归零，挂起的重连定时器（若有）作废。
          this.reconnectAttempts = 0;
          this.clearReconnectTimer();
        } else if (status === "closed") {
          // 主动 close（dispose）后不重连；失败关闭走指数退避自动续流。
          this.scheduleReconnect();
        }
      }),
    );
    // debugResult 既走帧流进 tail，又在这里按 requestId 唤醒等待者。
    this.disposers.push(
      carrier.on("debugResult", (payload) => {
        const resolve = this.debugWaiters.get(payload.requestId);
        if (resolve) {
          this.debugWaiters.delete(payload.requestId);
          resolve(payload.data);
        }
      }),
    );
  }

  // ───────────────────────── external store 协议（useSyncExternalStore 适配） ─────────────────────────

  getState(): ClientState {
    return this.state;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispatch(action: ClientAction): void {
    this.state = reduce(this.state, action);
    for (const listener of this.listeners) listener();
  }

  // ───────────────────────── 挂载与重建 ─────────────────────────

  /**
   * 挂载：先挂好跨世代的 _hello 等待，再开事件流，hello 到达后发快照三连。
   *
   * 两个次序/生命周期纪律（都有 dogfood 实测事故背书）：
   * 1. 为什么不能"先快照后开 WS"：debugQuery 的 HTTP 响应只有 202 投递回执，配对的
   *    debugResult 是投影总线事件，唯一回程是这条 WS——WS 不开，querySnapshot 的等待者
   *    永不兑现，Promise.allSettled 不返回，open() 又排在它后面，形成循环等待。
   * 2. 为什么 hello 等待挂在 store 自己的控制帧通道而不是 carrier.whenHello()：
   *    whenHello() 是每代 socket 一个的一次性承诺，首连若在 open 后、_hello 前失败，
   *    自动重连产生的新 _hello 不会兑现旧世代承诺，mount 会随首连失败整体死亡——
   *    即使重连成功、连接灯转绿，快照三连也永远不发。控制帧通道在构造期注册、
   *    跨重连世代存活，哪一代连接送达的 _hello 都能唤醒挂载。
   * 首连 open() 抛错因此不致命：socket close 会触发自动重连，helloArrived 照常兑现。
   * hello 之后两条装配形态都成立：有环时环回放补齐连接前历史，无环（spec §8.6）时
   * debugResult 以 seq:0 实时透传送达 available:false，对话面均可用。
   * 任一快照失败不阻断连接——available:false/缺场由空态渲染兜底。
   */
  async mount(): Promise<void> {
    // 先挂等待再 open：同步注册，不存在"open 与订阅之间的早到帧"窗口。
    const helloArrived = this.waitForHello();
    try {
      await this.carrier.open();
    } catch {
      // 首连失败交给自动重连兜底（closed → 指数退避 → 新世代 _hello），
      // 不在此重抛：重抛会让 mount 整体死亡，重连成功也无人再发快照三连。
    }
    await helloArrived;
    const snapshots = await Promise.allSettled([
      this.querySnapshot("assembly"),
      this.querySnapshot("turnState"),
      this.querySnapshot("timeline"),
    ]);
    for (const result of snapshots) {
      if (result.status === "fulfilled") {
        this.dispatch({ type: "snapshot", data: result.value as DebugSnapshot });
      }
    }
  }

  /**
   * 等协议首帧 _hello，订阅挂在构造期建立、跨重连世代存活的控制帧通道上。
   * 与 carrier.whenHello() 的区别是本等待不绑定某一代 socket：首连失败后重连世代
   * 送达的 _hello 同样兑现它。store 已释放时拒绝，避免挂载承诺永久泄漏。
   */
  private waitForHello(): Promise<HelloPayload> {
    return new Promise<HelloPayload>((resolve, reject) => {
      const off = this.carrier.onControlFrame((frame) => {
        if (frame.event !== "_hello") return;
        off();
        resolve(frame.payload as HelloPayload);
      });
      if (this.disposed) {
        off();
        reject(new Error("store 已释放，挂载中止"));
      }
    });
  }

  /** _gap 后的标准恢复动作：丢弃增量幻想，快照三连重建后复位红态。 */
  private async rebuildAfterGap(): Promise<void> {
    const snapshots = await Promise.allSettled([
      this.querySnapshot("assembly"),
      this.querySnapshot("turnState"),
      this.querySnapshot("timeline"),
    ]);
    for (const result of snapshots) {
      if (result.status === "fulfilled") {
        this.dispatch({ type: "snapshot", data: result.value as DebugSnapshot });
      }
    }
    this.dispatch({ type: "gapResolved" });
  }

  /** 发一条 debugQuery 并等配对 debugResult；requestId 本地单调，重连后也不撞名。 */
  private querySnapshot(query: "assembly" | "turnState" | "timeline"): Promise<unknown> {
    this.requestCounter += 1;
    const requestId = `web-q-${this.requestCounter}`;
    const done = new Promise<unknown>((resolve) => {
      this.debugWaiters.set(requestId, resolve);
    });
    return this.carrier
      .send({ kind: "debugQuery", requestId, query })
      .then(() => done)
      .catch((error: unknown) => {
        this.debugWaiters.delete(requestId);
        throw error;
      });
  }

  // ───────────────────────── 指令封装（组件只调语义方法，不拼 RuntimeCommand） ─────────────────────────

  /** 发用户消息：先乐观插 user 气泡（指令通道无回声帧），再投递指令。 */
  async sendUserMessage(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.localCounter += 1;
    // 乐观气泡盖"发送时刻"：后续 userMessageStarted 帧认领时保留这个时间，不被帧到达时刻覆盖。
    this.dispatch({
      type: "userMessageSent",
      localId: `local-${this.localCounter}`,
      text: trimmed,
      createdAt: Date.now(),
    });
    this.dispatch({ type: "transportErrorCleared" });
    try {
      await this.carrier.send({ kind: "sendUserMessage", text: trimmed });
    } catch (error) {
      this.dispatch({
        type: "transportError",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 中断当前 turn；传输失败同样折进 transportError 供界面提示。 */
  async abortTurn(): Promise<void> {
    try {
      await this.carrier.send({ kind: "abortTurn" });
    } catch (error) {
      this.dispatch({
        type: "transportError",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 权限应答：本地先撤卡（202 返回时 turn 事件可能已把卡扫掉，双保险不冲突）。 */
  async respondPermission(requestId: string, response: PermissionResponse): Promise<void> {
    this.dispatch({ type: "permissionResolved", requestId });
    try {
      await this.carrier.send({ kind: "respondPermission", requestId, response });
    } catch (error) {
      this.dispatch({
        type: "transportError",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 插件 reload（侧栏调试入口）；与 REPL 走同一指令联合，无 web 特权操作。 */
  async reloadPlugin(name: string): Promise<void> {
    try {
      await this.carrier.send({ kind: "pluginsReload", name });
    } catch (error) {
      this.dispatch({
        type: "transportError",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * 懒展开工具卡正文：debugQuery:messages 取本 turn 消息，按 toolCallId 找 tool_result
   * 块回填。β2 不做跨 turn 记忆，找不到时 detail 给 null，组件显"正文不可用"。
   */
  async expandTool(toolCallId: string, turnId?: string): Promise<void> {
    this.requestCounter += 1;
    const requestId = `web-q-${this.requestCounter}`;
    const done = new Promise<unknown>((resolve) => {
      this.debugWaiters.set(requestId, resolve);
    });
    try {
      await this.carrier.send({
        kind: "debugQuery",
        requestId,
        query: "messages",
        ...(turnId ? { turnId } : {}),
      });
      const data = (await done) as Extract<DebugSnapshot, { query: "messages" }> | { available: false };
      let detail: unknown = null;
      if ("available" in data && data.available) {
        for (const message of data.messages as Array<{ content?: unknown }>) {
          const blocks = Array.isArray(message.content) ? message.content : [];
          const hit = blocks.find(
            (block) =>
              (block as { type?: string; toolCallId?: string }).type === "tool_result" &&
              (block as { toolCallId?: string }).toolCallId === toolCallId,
          );
          if (hit) {
            detail = hit;
            break;
          }
        }
      }
      this.dispatch({ type: "toolDetail", toolCallId, detail });
    } catch (error) {
      this.dispatch({ type: "toolDetail", toolCallId, detail: { error: String(error) } });
    }
  }

  /**
   * 装配面增量刷新：pluginLoaded/pluginUnloaded 事件本身不带完整拓扑（载荷无插件属主），
   * 装配视图在见到这两类帧后重拉 assembly 快照。失败静默保留旧快照（空态/旧图都比白屏强）。
   */
  async refreshAssembly(): Promise<void> {
    try {
      const data = await this.querySnapshot("assembly");
      this.dispatch({ type: "snapshot", data: data as DebugSnapshot });
    } catch {
      // 传输失败时旧快照继续展示，连接灯/底栏负责表达断线态。
    }
  }

  // ───────────────────────── 纯本地动作 ─────────────────────────

  setView(view: Partial<ViewState>): void {
    this.dispatch({ type: "setView", view });
  }

  setTailPaused(paused: boolean): void {
    this.dispatch({ type: "setTailPaused", paused });
  }

  clearTransportError(): void {
    this.dispatch({ type: "transportErrorCleared" });
  }

  /**
   * 手动重连（侧栏/底栏入口）：作废自动退避队列、计数归零后按当前水位续流。
   * ?since=lastSeq 由 carrier 拼到 WS URL，重叠帧回店后由构造期挂的 seq 闸门去重。
   */
  reconnect(): Promise<void> {
    this.clearReconnectTimer();
    this.reconnectAttempts = 0;
    return this.carrier.reconnect(this.state.lastSeq);
  }

  /**
   * 自动重连调度（M4）：closed 状态触发，指数退避 250ms→…→10s 封顶。
   * 重连失败时 carrier 会再发 closed，由状态回调排下一轮；rejection 路径再兜底一次，
   * 双重入口由 reconnectScheduled 标志收敛成单个在飞定时器。
   */
  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectScheduled) return;
    this.reconnectScheduled = true;
    const delay = backoffDelayMs(this.reconnectAttempts);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectScheduled = false;
      this.reconnectTimer = undefined;
      if (this.disposed) return;
      this.reconnectAttempts += 1;
      this.carrier.reconnect(this.state.lastSeq).catch(() => {
        // 正常路径下失败会经 "closed" 状态继续退避；状态回调缺席时这里兜底，不吞错。
        if (!this.disposed) this.scheduleReconnect();
      });
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.reconnectScheduled = false;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearReconnectTimer();
    for (const dispose of this.disposers) dispose();
    this.disposers.length = 0;
    this.listeners.clear();
    this.debugWaiters.clear();
    this.carrier.close();
  }
}
