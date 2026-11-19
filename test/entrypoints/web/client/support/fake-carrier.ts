/**
 * jsdom 冒烟专用假载体：只实现 StoreCarrier 窄接口，零 socket、零定时器。
 * 与 store.test.ts 内的 FakeCarrier 分开：那个要模拟时序与失败注入，这个只喂 UI。
 */
import type { RuntimeCommand } from "../../../../../src/v2/contract/commands.js";
import type { ProjectionEvents } from "../../../../../src/v2/contract/events.js";
import type {
  CarrierConnectionStatus,
  ControlFrame,
} from "../../../../../src/entrypoints/web/client/lib/carrier-http-ws.js";
import type { StoreCarrier } from "../../../../../src/entrypoints/web/client/src/lib/store.js";

type BusinessFrame = { seq: number; event: string; payload: unknown };

export class UiFakeCarrier implements StoreCarrier {
  readonly commands: RuntimeCommand[] = [];
  seq = 0;

  /**
   * 运行时配置假数据（namespace → 键值表），驱动 configGet/configNamespaces
   * 的自动配对回程；测试可随时改表后发 configChanged 帧模拟服务端落盘广播。
   */
  configData: Record<string, Record<string, unknown>> = {};

  private readonly nameHandlers = new Map<string, Set<(payload: never) => void>>();
  private readonly frameHandlers = new Set<(frame: BusinessFrame) => void>();
  private readonly controlHandlers = new Set<(frame: ControlFrame) => void>();
  private readonly statusHandlers = new Set<(status: CarrierConnectionStatus) => void>();

  send(command: RuntimeCommand): Promise<void> {
    this.commands.push(command);
    // debugQuery 自动配对回程，让工具卡懒展开在冒烟里能走通完整链路。
    if (command.kind === "debugQuery") {
      const data =
        command.query === "messages"
          ? {
              available: true,
              query: "messages",
              turnId: "t-1",
              messages: [
                {
                  content: [
                    { type: "tool_result", toolCallId: "tc-1", content: "file contents here", isError: false },
                  ],
                },
              ],
            }
          : { available: false };
      const handlers = this.nameHandlers.get("debugResult");
      handlers?.forEach((fn) => fn({ requestId: command.requestId, data } as never));
    }
    // 配置查询自动配对：namespaces 回当前假数据的键集合，configGet 回对应 namespace 的值。
    if (command.kind === "configNamespaces") {
      this.emitNamed("configResult", {
        requestId: command.requestId,
        values: {},
        namespaces: Object.keys(this.configData),
      });
    }
    if (command.kind === "configGet") {
      this.emitNamed("configResult", {
        requestId: command.requestId,
        values: this.configData[command.namespace] ?? {},
      });
    }
    // β4 素材/模板查询自动配对，让画布与模板流程在冒烟里走通完整链路。
    if (command.kind === "materialsQuery") {
      this.emitNamed("materialsResult", {
        requestId: command.requestId,
        items: this.materials,
      });
    }
    if (command.kind === "assemblyTemplateList") {
      this.emitNamed("templateListResult", {
        requestId: command.requestId,
        templates: [
          { id: "empty", label: "空装配" },
          { id: "builtin-body", label: "内置人体" },
        ],
      });
    }
    return Promise.resolve();
  }

  /** β4 画布冒烟的素材假数据；测试可直接改表后重新查询。 */
  materials: ProjectionEvents["materialsResult"]["items"] = [];

  on<K extends keyof ProjectionEvents>(
    event: K,
    handler: (payload: ProjectionEvents[K]) => void,
  ): () => void {
    // ProjectionEvents 带 string 索引签名，keyof 含 number，Map 键统一收窄成 string。
    const name = event as string;
    let set = this.nameHandlers.get(name);
    if (!set) {
      set = new Set();
      this.nameHandlers.set(name, set);
    }
    set.add(handler as (payload: never) => void);
    return () => set!.delete(handler as (payload: never) => void);
  }

  onBusinessFrame(handler: (frame: BusinessFrame) => void): () => void {
    this.frameHandlers.add(handler);
    return () => this.frameHandlers.delete(handler);
  }

  onControlFrame(handler: (frame: ControlFrame) => void): () => void {
    this.controlHandlers.add(handler);
    return () => this.controlHandlers.delete(handler);
  }

  onStatusChange(handler: (status: CarrierConnectionStatus) => void): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  async open(): Promise<void> {}

  /** 最近一次 reconnect 携带的 since 水位（断言 ?since 续流用）。 */
  lastSince: number | undefined;

  async reconnect(since?: number): Promise<void> {
    this.lastSince = since;
    // 模拟真 carrier 的生命周期：connect 入口先发 connecting，socket open 后
    // 发 open，协议首帧 _hello 紧随其后（store 据此复位退避与观测可用性）。
    this.statusHandlers.forEach((fn) => fn("connecting"));
    await Promise.resolve();
    this.statusHandlers.forEach((fn) => fn("open"));
    this.emitHello({ serverTs: Date.now(), ringSize: 512, workspace: "/tmp/fake-ws" });
  }

  close(): void {
    this.frameHandlers.clear();
    this.controlHandlers.clear();
    this.statusHandlers.clear();
  }

  // ── 测试驱动入口 ──

  emitFrame(seq: number, event: string, payload: unknown): void {
    this.seq = Math.max(this.seq, seq);
    this.frameHandlers.forEach((fn) => fn({ seq, event, payload }));
  }

  /**
   * 名称通道驱动入口：store 的配对等待者（debugResult/configResult/
   * pluginBuildResult）经 on(name) 订阅，emitFrame 只走帧流通道唤不醒它们。
   * 真实 carrier 同一帧 fan-out 两条通道；需要两侧同时消费的测试就双发。
   */
  emitNamed(event: string, payload: unknown): void {
    this.nameHandlers.get(event)?.forEach((fn) => fn(payload as never));
  }

  emitStatus(status: CarrierConnectionStatus): void {
    this.statusHandlers.forEach((fn) => fn(status));
  }

  emitHello(payload: ControlFrame["payload"]): void {
    const frame: ControlFrame = { event: "_hello", payload };
    this.controlHandlers.forEach((fn) => fn(frame));
  }
}
