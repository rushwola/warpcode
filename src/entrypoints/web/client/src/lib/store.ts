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
import type {
  DebugSnapshot,
  HelloPayload,
  MaterialEntry,
  PluginBuildResult,
  SaveAssemblyCommand,
} from "./contract.js";
import type { BridgeCommand } from "./bridge-protocol.js";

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
  /**
   * 三类应答事件的配对等待者：键 `${event}:${requestId}`，值记事件名与 resolve。
   * HTTP 202 只代表投递，配对回程只走 WS 下行，订阅必须在 send 之前挂好（见 mount 注释）。
   * 显式 resolve 存表而非 Promise.withResolvers：dispose 可统一清表，无悬挂承诺。
   */
  private readonly waiters = new Map<
    string,
    { event: string; resolve: (payload: unknown) => void }
  >();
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
    // 三类应答事件既走帧流进 tail/reducer，又在这里按 requestId 唤醒配对等待者。
    // 订阅在构造期一次挂好：任何语义方法都保证"先登记等待、再 send 指令"，
    // HTTP 202 晚于 dispatch 时回程也有等待者接住，不存在事件早到丢失的窗口。
    this.disposers.push(
      carrier.on("debugResult", (payload) => {
        // debugResult 信封是 {requestId, data}：等待者约定拿 data 快照体而非整个信封。
        this.drainWaiter("debugResult", payload.requestId, payload.data);
      }),
    );
    this.disposers.push(
      carrier.on("pluginBuildResult", (payload) => {
        this.drainWaiter("pluginBuildResult", payload.requestId, payload);
      }),
    );
    this.disposers.push(
      carrier.on("configResult", (payload) => {
        this.drainWaiter("configResult", payload.requestId, payload);
      }),
    );
    // β4 素材查询走 waiter 配对；assemblySaved 是写后广播，由 reducer 折叠。
    this.disposers.push(
      carrier.on("materialsResult", (payload) => {
        this.drainWaiter("materialsResult", payload.requestId, payload);
      }),
    );
    this.disposers.push(
      carrier.on("templateListResult", (payload) => {
        this.drainWaiter("templateListResult", payload.requestId, payload);
      }),
    );
  }

  /** 等待者键：事件名与 requestId 双键，不同事件的同 id 等待不会互吞。 */
  private waiterKey(event: string, requestId: string): string {
    return `${event}:${requestId}`;
  }

  /** 登记配对等待；必须在 send 之前调用，堵上"202 早于订阅"的时序窗。 */
  private registerWaiter(
    event: string,
    requestId: string,
    resolve: (payload: unknown) => void,
  ): void {
    this.waiters.set(this.waiterKey(event, requestId), { event, resolve });
  }

  /** 事件到达时按双键唤醒；无等待者返回 false（该帧只走 tail/reducer 折叠）。 */
  private drainWaiter(event: string, requestId: string, payload: unknown): boolean {
    const key = this.waiterKey(event, requestId);
    const waiter = this.waiters.get(key);
    if (!waiter) return false;
    this.waiters.delete(key);
    waiter.resolve(payload);
    return true;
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
      this.registerWaiter("debugResult", requestId, resolve);
    });
    return this.carrier
      .send({ kind: "debugQuery", requestId, query })
      .then(() => done)
      .catch((error: unknown) => {
        this.waiters.delete(this.waiterKey("debugResult", requestId));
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
   * 只构建不装载：发 pluginsBuild 并等配对 pluginBuildResult。
   * 构建失败（语法错等）不 reject——loader 把失败收敛成 ok:false 的结果事件，
   * 构建面板读 diagnostics 即可；只有传输层失败（指令没进 dispatcher）才向上抛。
   */
  async buildPlugin(name: string): Promise<PluginBuildResult> {
    this.requestCounter += 1;
    const requestId = `web-build-${this.requestCounter}`;
    const done = new Promise<PluginBuildResult>((resolve) => {
      this.registerWaiter("pluginBuildResult", requestId, (payload) =>
        resolve(payload as PluginBuildResult),
      );
    });
    try {
      await this.carrier.send({ kind: "pluginsBuild", requestId, name });
      return await done;
    } catch (error) {
      this.waiters.delete(this.waiterKey("pluginBuildResult", requestId));
      throw error;
    }
  }

  /**
   * 装载插件：可能触发 plugin_trust 信任问句，问句走既有权限卡回路
   *（permissionRequested 帧 → respondPermission），本方法只负责把指令送进 dispatcher。
   */
  async mountPlugin(name: string): Promise<void> {
    try {
      await this.carrier.send({ kind: "pluginsMount", name });
    } catch (error) {
      this.dispatch({
        type: "transportError",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** β4 拉取素材目录：materialsResult 按 requestId 配对，失败抛给画布自行提示。 */
  async queryMaterials(requestId: string): Promise<MaterialEntry[]> {
    const done = new Promise<{ items: MaterialEntry[] }>((resolve) => {
      this.registerWaiter("materialsResult", requestId, (payload) =>
        resolve(payload as { items: MaterialEntry[] }),
      );
    });
    try {
      await this.carrier.send({ kind: "materialsQuery", requestId });
      const result = await done;
      this.dispatch({ type: "materialsReceived", items: result.items });
      return result.items;
    } catch (error) {
      this.waiters.delete(this.waiterKey("materialsResult", requestId));
      throw error;
    }
  }

  /** β4 画布整体保存：服务端权威校验失败会 reject（BindingTargetError → 4xx）。 */
  async saveAssembly(draft: SaveAssemblyCommand): Promise<void> {
    await this.carrier.send({ kind: "assemblySave", ...draft });
  }

  /** β4 查装配模板列表，按 requestId 与 templateListResult 配对。 */
  async queryTemplates(requestId: string): Promise<Array<{ id: string; label: string }>> {
    const done = new Promise<{ templates: Array<{ id: string; label: string }> }>((resolve) => {
      this.registerWaiter("templateListResult", requestId, (payload) =>
        resolve(payload as { templates: Array<{ id: string; label: string }> }),
      );
    });
    try {
      await this.carrier.send({ kind: "assemblyTemplateList", requestId });
      return (await done).templates;
    } catch (error) {
      this.waiters.delete(this.waiterKey("templateListResult", requestId));
      throw error;
    }
  }

  /** β4 应用装配模板（破坏性整体替换，UI 负责二次确认）。 */
  async applyTemplate(template: string): Promise<void> {
    await this.carrier.send({ kind: "assemblyTemplateApply", template });
  }

  /** 卸载插件：无应答事件，效果看 pluginUnloaded 帧折叠进 clientPlugins 与装配快照。 */
  async unmountPlugin(name: string): Promise<void> {
    try {
      await this.carrier.send({ kind: "pluginsUnmount", name });
    } catch (error) {
      this.dispatch({
        type: "transportError",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** β4.0 加入装配：把磁盘草稿登记进 assembly.jsonc（只登记，不挂载）。 */
  async joinAssembly(name: string): Promise<void> {
    try {
      await this.carrier.send({ kind: "pluginsJoin", name });
    } catch (error) {
      this.dispatch({
        type: "transportError",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** β4.0 移出清单：删 assembly 条目但保留磁盘目录，插件回到草稿分组。 */
  async leaveAssembly(name: string): Promise<void> {
    try {
      await this.carrier.send({ kind: "pluginsLeave", name });
    } catch (error) {
      this.dispatch({
        type: "transportError",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 查运行时配置 namespace 列表（M4 设置页运行时分区的第一步）。 */
  async configNamespaces(): Promise<string[]> {
    const result = await this.requestConfig((requestId) => ({
      kind: "configNamespaces",
      requestId,
    }));
    return result.namespaces ?? [];
  }

  /** 读单个 namespace 的配置值；服务端对未知 namespace 回空 values，调用方无需特殊处理。 */
  async getConfig(namespace: string): Promise<Record<string, unknown>> {
    const result = await this.requestConfig((requestId) => ({
      kind: "configGet",
      requestId,
      namespace,
    }));
    return result.values;
  }

  /**
   * 写运行时配置（β3 M4 设置页运行时分区）。
   * configSet 是无 requestId 的单向指令，没有配对应答：服务端落盘后推 configChanged
   * 投影帧，组件按尾帧信号重拉对账，本地不乐观改值——配置真相只在服务端 config 脏腑。
   */
  async setConfig(namespace: string, key: string, value: unknown): Promise<void> {
    try {
      await this.carrier.send({ kind: "configSet", namespace, key, value });
    } catch (error) {
      this.dispatch({
        type: "transportError",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * configResult 配对等待的共用骨架：namespaces 查询与单 namespace 读取复用同一通道。
   * 传输失败时摘除等待者并 re-throw，调用方自行决定折 transportError 还是继续上抛。
   */
  private async requestConfig(
    build: (requestId: string) => RuntimeCommand,
  ): Promise<{ values: Record<string, unknown>; namespaces?: string[] }> {
    this.requestCounter += 1;
    const requestId = `web-cfg-${this.requestCounter}`;
    const done = new Promise<{
      values: Record<string, unknown>;
      namespaces?: string[];
    }>((resolve) => {
      this.registerWaiter("configResult", requestId, (payload) => {
        const record = payload as {
          values?: Record<string, unknown>;
          namespaces?: string[];
        };
        resolve({
          values: record.values ?? {},
          ...(Array.isArray(record.namespaces) ? { namespaces: record.namespaces } : {}),
        });
      });
    });
    try {
      await this.carrier.send(build(requestId));
      return await done;
    } catch (error) {
      this.waiters.delete(this.waiterKey("configResult", requestId));
      throw error;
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
      this.registerWaiter("debugResult", requestId, resolve);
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

  // ───────────────────────── iframe 窄桥宿主专用缝（β3 M4） ─────────────────────────

  /**
   * 订阅投影事件：ui-bridge-host 的 fan-out 源。暴露事件订阅而非整个 carrier，
   * 让桥宿主拿不到重连/close 等传输控制权，能力面与白名单校验后的需求严格对齐。
   */
  onProjectionEvent<K extends keyof ProjectionEvents>(
    event: K,
    handler: (payload: ProjectionEvents[K]) => void,
  ): () => void {
    return this.carrier.on(event, handler);
  }

  /**
   * 代发 iframe 白名单指令：与浏览器自身 UI 走同一个 carrier、同一个 dispatcher，
   * 沙箱插件与 REPL 同权，不存在第二条特权通道。入参类型已被桥协议收窄为冻结子集。
   */
  async sendBridgeCommand(command: BridgeCommand): Promise<void> {
    await this.carrier.send(command);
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
    this.waiters.clear();
    this.carrier.close();
  }
}
