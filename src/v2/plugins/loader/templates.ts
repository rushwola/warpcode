/**
 * 脚手架模板（β3）：服务端常量字符串，不引模板引擎。
 *
 * Rule of Three 之前只提供两个模板，新模板等出现第三种真实形态再加。
 * 模板本身就是 β3 的教学载体：host 半文件头讲穴道命名、四语义与"无运行时内核导入"
 * 纪律；client 半附带框架无关的 ui-bridge 自包含副本（protocol v1，见 client/bridge.ts）。
 *
 * 注意：模板产出的是"插件作者可读的源码"，不是 esbuild 产物——
 * 落盘后仍走同一个 loader 构建/信任/装载单轨，没有第二条特权通道。
 */

/** 允许的模板 id 白名单；路由层与 workspace 脏腑都按这张表拒绝未知模板。 */
export const SCAFFOLD_TEMPLATE_IDS = ["needle", "needle-client"] as const;
export type ScaffoldTemplateId = (typeof SCAFFOLD_TEMPLATE_IDS)[number];

/** 模板产出：插件相对路径（正斜杠）→ 文件文本。 */
export type TemplateFiles = Record<string, string>;

/** 模板内对名字做一次转义，防模板插值把引号/反斜杠带进 TS 字符串字面量。 */
function escapeForStringLiteral(name: string): string {
  return name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** host 半的教学针：两模板共用同一份 index.ts。 */
function needleHostIndex(name: string): string {
  const safeName = escapeForStringLiteral(name);
  return `// ${name} 的 host 半：跑在 Node 侧、装配进内核经络的 Plugin。
//
// 穴道命名 = 时机（before/after）× 段（ru/cai/mou/xing/fu/he，中脉六段）。
// 针的四种语义：
//   observe       只观察，next() 照常调用，不改气（本模板用的就是它）；
//   wrap          包住下游，可在 next 前后改写进出数据（如注入 system 消息）；
//   short-circuit 不调 next，直接短路整条段（谨慎用，会改变 turn 语义）；
//   insert        向当前段插入额外产物（工具脉等有插入契约的场景）。
//
// 纪律：对 warpcode/kernel-types 只允许 type-only 导入——打包时类型被擦除，
// 产物里不存在任何内核运行时依赖（构建产物有 grep 断言兜底）。
import type { Plugin } from "warpcode/kernel-types";

const plugin: Plugin = {
  name: "${safeName}",
  setup(ctx) {
    // before:mou = "谋"段（模型调用）之前。observe 针适合打点、观测与日志类副作用。
    ctx.on("central", "before:mou", { kind: "observe" }, async (_qi, next) => {
      // TODO: 在这里写你的观测逻辑；做完必须照常 await next()，否则 turn 会断流。
      await next();
    });
  },
};

export default plugin;
`;
}

/** ui-bridge 自包含副本（protocol v1）：模板里的这段注释也是漂移告警线。 */
function clientBridge(): string {
  return `// ui-bridge 自包含副本（warpcode ui-bridge protocol v1）。
//
// 本文件刻意零导入、框架无关：React/Vue/原生代码都在它之上写组件。
// 宿主侧的同协议校验在 bridge-protocol.ts，两边用形状测试双向钉住；
// 协议升级时本模板副本需要同步（v2.1 计划收敛为真正的 @warpcode/* 包导出）。
//
// 隔离事实：本文件运行在 sandbox="allow-scripts" 的 opaque-origin iframe 里，
// 没有 localStorage/cookie/同源 fetch 资格，与宿主的唯一通路是 window.parent.postMessage。

/** 协议版本号：宿主 hello 帧携带，不一致的消息双方都应忽略。 */
export const UI_BRIDGE_PROTOCOL = 1 as const;

/** iframe → 父窗口的外发帧形状（宿主按 frameId + event.source 双校验）。 */
export type UiBridgeOutbound =
  | { type: "warpcode:ready"; frameId: string }
  | { type: "warpcode:subscribe"; frameId: string; events: string[] }
  | { type: "warpcode:command"; frameId: string; requestId: string; command: unknown };

/** 父窗口 → iframe 的内入帧形状。 */
export type UiBridgeInbound =
  | {
      type: "warpcode:hello";
      protocol: 1;
      frameId: string;
      plugin: string;
      tokens: Record<string, string>;
    }
  | { type: "warpcode:event"; frameId: string; event: string; payload: unknown }
  | {
      type: "warpcode:command-result";
      frameId: string;
      requestId: string;
      ok: boolean;
      error?: { name: string; message: string };
    };

export interface UiBridge {
  /** 宿主经 iframe src 的 frameId 查询参数下发的身份；空串表示宿主没给身份，消息会被拒。 */
  readonly frameId: string;
  /** 订阅一个冻结投影事件；返回取消函数。重复订阅同一事件只发一次 subscribe 帧。 */
  subscribe(event: string, handler: (payload: unknown) => void): () => void;
  /** 经宿主代发一条白名单指令，按 requestId 配对回程；拒绝/失败转 rejection。 */
  command(command: object): Promise<void>;
  /** 注册握手回调：宿主回 hello 时把设计令牌（--w-* 计算值）交给 iframe。 */
  onHello(handler: (tokens: Record<string, string>) => void): void;
}

/**
 * 创建窄桥。构造即发 ready；frameId 来自构件 URL 查询参数
 * （宿主拼 iframe src 时附加，iframe 自身无法伪造可信身份）。
 */
export function createUiBridge(): UiBridge {
  const frameId = new URL(window.location.href).searchParams.get("frameId") ?? "";
  const subscribers = new Map<string, Set<(payload: unknown) => void>>();
  // 显式 resolve/reject 存表：不用 Promise.withResolvers，配对语义与宿主 waiter 表同构。
  const pending = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
  let helloHandler: ((tokens: Record<string, string>) => void) | undefined;

  const post = (frame: UiBridgeOutbound): void => {
    // targetOrigin 给 "*"：iframe 是 opaque origin，无法知道父窗口 origin；
    // 安全性由 sandbox + 宿主侧 source/frameId 双校验承担，而不是 targetOrigin。
    window.parent.postMessage(frame, "*");
  };

  const onMessage = (event: MessageEvent): void => {
    // 只收父窗口；data 做形状防御，畸形帧静默忽略，绝不抛进插件代码。
    if (event.source !== window.parent) return;
    const frame = event.data as UiBridgeInbound | null;
    if (frame === null || typeof frame !== "object" || frame.frameId !== frameId) return;

    if (frame.type === "warpcode:hello") {
      if (frame.protocol !== UI_BRIDGE_PROTOCOL) return;
      helloHandler?.(frame.tokens);
      return;
    }
    if (frame.type === "warpcode:event") {
      subscribers.get(frame.event)?.forEach((handler) => handler(frame.payload));
      return;
    }
    if (frame.type === "warpcode:command-result") {
      const waiter = pending.get(frame.requestId);
      if (!waiter) return;
      pending.delete(frame.requestId);
      if (frame.ok) waiter.resolve();
      else waiter.reject(new Error(frame.error?.message ?? "桥指令执行失败"));
    }
  };
  window.addEventListener("message", onMessage);

  post({ type: "warpcode:ready", frameId });

  return {
    frameId,
    subscribe(event, handler) {
      let set = subscribers.get(event);
      if (!set) {
        set = new Set();
        subscribers.set(event, set);
        post({ type: "warpcode:subscribe", frameId, events: [event] });
      }
      set.add(handler);
      return () => set!.delete(handler);
    },
    command(command) {
      const requestId = crypto.randomUUID();
      return new Promise<void>((resolve, reject) => {
        pending.set(requestId, { resolve, reject });
        post({ type: "warpcode:command", frameId, requestId, command });
      });
    },
    onHello(handler) {
      helloHandler = handler;
    },
  };
}
`;
}

/** React 演示组件：订阅 textDelta 累积成流，挂载时经桥发一次只读 debugQuery。 */
function clientIndex(name: string): string {
  const safeName = escapeForStringLiteral(name);
  return `// ${name} 的 client 半：跑在 null-origin 沙箱 iframe 里的浏览器 UI。
//
// 这里没有任何内核导入，与宿主的全部交互都经 ./bridge.js 的 postMessage 窄桥：
// 能订阅的只是冻结投影事件的子集，能发的只是七条白名单指令（见宿主 bridge-protocol）。
// React 由 esbuild browser 构建整包打进产物，插件目录自包含、无需运行时 node_modules。
import React, { useEffect, useReducer } from "react";
import { createRoot } from "react-dom/client";
import { createUiBridge } from "./bridge.js";
import "./styles.css";

interface TextDeltaPayload {
  text: string;
}

export function PluginPanel(): React.ReactElement {
  // 最多保留最近 200 片增量，防止长对话把 iframe 内存撑爆。
  const [chunks, appendChunk] = useReducer(
    (state: string[], chunk: string): string[] => [...state, chunk].slice(-200),
    [],
  );

  useEffect(() => {
    const bridge = createUiBridge();

    // 订阅模型文本增量：textDelta 载荷形状是 { text: string }。
    const unsubscribe = bridge.subscribe("textDelta", (payload) => {
      const delta = payload as TextDeltaPayload;
      if (typeof delta.text === "string" && delta.text !== "") appendChunk(delta.text);
    });

    // 挂载即发一条只读装配查询，演示指令回程（结果走 warpcode:command-result）。
    bridge
      .command({ kind: "debugQuery", requestId: crypto.randomUUID(), query: "assembly" })
      .catch((error: unknown) => console.warn("[${safeName}] debugQuery 失败：", error));

    // 宿主设计令牌经握手注入 :root，插件视觉与宿主一体。
    bridge.onHello((tokens) => {
      for (const [key, value] of Object.entries(tokens)) {
        document.documentElement.style.setProperty(key, value);
      }
    });

    return unsubscribe;
  }, []);

  return (
    <div className="needle-client-root">
      <h3 className="needle-client-title">${safeName} · client 半</h3>
      <pre className="needle-client-stream">{chunks.join("")}</pre>
    </div>
  );
}

// 沙箱文档没有别的启动器：模块求值即挂载，这是 esbuild 单入口的约定。
// 容器挂在 body 下并带专用类名，作者可以改成自己的挂载点但不要假设宿主 DOM 存在。
const container = document.createElement("div");
container.className = "needle-client-mount";
document.body.appendChild(container);
createRoot(container).render(<PluginPanel />);
`;
}

/** 最小样式：只用宿主经 hello 注入的 --w-* 令牌，不自带颜色魔法值。 */
function clientStyles(): string {
  return `.needle-client-root {
  padding: 12px;
  color: var(--w-text, #e6e6e6);
  background: var(--w-bg-panel, transparent);
  font-family: var(--w-font-mono, monospace);
}

.needle-client-title {
  margin: 0 0 8px;
  font-size: var(--w-font-lg, 14px);
  color: var(--w-accent, #7cc4ff);
}

.needle-client-stream {
  margin: 0;
  max-height: 240px;
  overflow: auto;
  white-space: pre-wrap;
  font-size: var(--w-font-sm, 12px);
  line-height: 1.5;
}
`;
}

/**
 * 按模板生成整套文件。调用方（pluginWorkspace 脏腑）负责名字白名单校验与落盘，
 * 本函数只产出文本，不做任何 IO。
 */
export function getScaffoldTemplate(
  name: string,
  template: ScaffoldTemplateId,
): TemplateFiles {
  const pluginManifest = {
    name,
    version: "0.0.1",
    entry: "index.ts",
    // needle-client 才有 client 半；needle 保持 host-only，联合 hash 与 α2 恒等。
    ...(template === "needle-client" ? { clientEntry: "client/index.tsx" } : {}),
  };

  const files: TemplateFiles = {
    "plugin.json": `${JSON.stringify(pluginManifest, null, 2)}\n`,
    "index.ts": needleHostIndex(name),
  };

  if (template === "needle-client") {
    files["client/index.tsx"] = clientIndex(name);
    files["client/bridge.ts"] = clientBridge();
    files["client/styles.css"] = clientStyles();
  }

  return files;
}
