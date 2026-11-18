/**
 * postMessage 窄桥协议宿主侧纯函数（β3 spec §7.4，protocol v1）。
 *
 * 视角约定沿用脚手架模板 client/bridge.ts：Inbound 是父窗口 → iframe 的帧，
 * Outbound 是 iframe → 父窗口的帧；宿主收到的是 Outbound，发的是 Inbound。
 * 本模块零 DOM 依赖（Window 身份以 unknown 传入做同一引用比较），node 可裸跑，
 * 与模板副本的形状一致性由 bridge-protocol 测试与模板形状标记测试双向钉住。
 *
 * 安全模型三层：
 *   1. source 身份 + frameId 双校验，未知 frameId 帧直接忽略（畸形只 warn 不抛，流外隔离）；
 *   2. 订阅白名单 = 26 个冻结投影事件名的子集，指令白名单 = 七条冻结 kind；
 *   3. pluginEvent 做属主隔离，插件之间互看不到对方的私有 UI 信封。
 * 本模块不碰 carrier：代发动作在 ui-bridge-host，纯函数只管"该不该放行"。
 */
import type { RuntimeCommand } from "../../../../../v2/contract/commands.js";
import { CLIENT_EVENT_NAMES } from "./contract.js";

/** 协议版本号：hello 帧携带，iframe 侧不一致即忽略；升版时模板副本必须同步。 */
export const BRIDGE_PROTOCOL_VERSION = 1 as const;

// ── 帧形状（与模板 client/bridge.ts 同形；改形状先改规格再两边同改） ──

export interface UiBridgeHelloFrame {
  type: "warpcode:hello";
  protocol: 1;
  frameId: string;
  plugin: string;
  /** 设计令牌（CSS 自定义属性计算值），只含字符串，不含路径/凭证。 */
  tokens: Record<string, string>;
}

export interface UiBridgeEventFrame {
  type: "warpcode:event";
  frameId: string;
  event: string;
  payload: unknown;
}

export interface UiBridgeCommandResultFrame {
  type: "warpcode:command-result";
  frameId: string;
  requestId: string;
  ok: boolean;
  error?: { name: string; message: string };
}

/** 父窗口 → iframe 的全部帧。 */
export type UiBridgeInbound =
  | UiBridgeHelloFrame
  | UiBridgeEventFrame
  | UiBridgeCommandResultFrame;

export interface UiBridgeReadyFrame {
  type: "warpcode:ready";
  frameId: string;
}

export interface UiBridgeSubscribeFrame {
  type: "warpcode:subscribe";
  frameId: string;
  events: string[];
}

export interface UiBridgeCommandFrame {
  type: "warpcode:command";
  frameId: string;
  requestId: string;
  /** 形状未知的指令；isAllowedBridgeCommand 收窄后才能交给 carrier。 */
  command: unknown;
}

/** iframe → 父窗口的全部帧。 */
export type UiBridgeOutbound =
  | UiBridgeReadyFrame
  | UiBridgeSubscribeFrame
  | UiBridgeCommandFrame;

/**
 * 指令白名单（β3 冻结子集，与 REPL 同权、无特权 API）。
 * 刻意排除 configSet、configNamespaces、全部 plugins 写指令与文件 REST——
 * 文件面根本不是桥协议的一部分，sandbox iframe 也发不出同源 fetch。
 * 后续扩面只改这张表并走 Rule of Three 评估。
 */
export const ALLOWED_BRIDGE_COMMANDS = [
  "sendUserMessage",
  "abortTurn",
  "respondPermission",
  "pluginsList",
  "debugQuery",
  "eventsReplay",
  "configGet",
] as const;

export type AllowedBridgeCommandKind = (typeof ALLOWED_BRIDGE_COMMANDS)[number];

/** 白名单指令的精确类型：校验通过后收窄成 RuntimeCommand 的可代发子集。 */
export type BridgeCommand = Extract<RuntimeCommand, { kind: AllowedBridgeCommandKind }>;

/** 安全收窄助手：只认普通对象，数组/null 不算。 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

/**
 * 订阅白名单校验：events 必须是字符串数组，且每个名字都在 26 个冻结事件名内。
 * 空数组在集合论上是合法子集（宿主侧当作无订阅处理），非数组/含非字符串/含陌生名一律拒绝。
 */
export function isSubsetOfFrozenEvents(events: unknown): events is string[] {
  if (!Array.isArray(events)) return false;
  const frozen = new Set<string>(CLIENT_EVENT_NAMES);
  return events.every((name) => typeof name === "string" && frozen.has(name));
}

/**
 * 指令白名单校验：只认带字符串 kind 且 kind 落在冻结七成员内的普通对象。
 * 不校验指令其余字段——放行后由 carrier/RuntimeCommand 类型与服务端 dispatch 兜底，
 * 桥的职责是"谁能发"，不是指令结构校验。
 */
export function isAllowedBridgeCommand(command: unknown): command is BridgeCommand {
  const record = asRecord(command);
  if (!record || typeof record.kind !== "string") return false;
  return (ALLOWED_BRIDGE_COMMANDS as readonly string[]).includes(record.kind);
}

/** 协议号校验：hello 帧之外的帧不带 protocol 字段，无需调用。 */
export function isSupportedProtocolVersion(value: unknown): boolean {
  return value === BRIDGE_PROTOCOL_VERSION;
}

/** 校验入参：宿主接收 iframe 外发帧时的上下文（frameId + Window 身份）。 */
export interface InboundFrameContext {
  /** 宿主为该 iframe 登记的 frameId；空串本身即非法身份。 */
  frameId: string;
  /** MessageEvent.source 的原始值。 */
  source: unknown;
  /** 宿主登记的 iframe contentWindow，source 必须与之同一引用。 */
  expectedSource: unknown;
}

/**
 * 校验 iframe → 父窗口的外发帧。任何畸形（非对象、frameId 不符/为空、source 身份不符、
 * 未知 type、订阅越权、指令越权）一律返回 false 而不抛异常：调用方据此忽略 + warn，
 * 绝不让坏消息伤进 turn 回路（流外隔离，spec §7.4 规则 5）。
 */
export function validateInboundFrame(
  data: unknown,
  context: InboundFrameContext,
): data is UiBridgeOutbound {
  try {
    if (context.frameId === "" || context.source == null) return false;
    if (context.source !== context.expectedSource) return false;
    const frame = asRecord(data);
    if (!frame || frame.frameId !== context.frameId) return false;

    switch (frame.type) {
      case "warpcode:ready":
        return true;
      case "warpcode:subscribe":
        return isSubsetOfFrozenEvents(frame.events);
      case "warpcode:command":
        return (
          typeof frame.requestId === "string" &&
          frame.requestId !== "" &&
          isAllowedBridgeCommand(frame.command)
        );
      default:
        return false;
    }
  } catch {
    // 形状探测理论上不抛（全部 typeof/成员访问），catch 是流外隔离的双保险。
    return false;
  }
}

function isStringRecord(value: unknown): value is Record<string, string> {
  const record = asRecord(value);
  return !!record && Object.values(record).every((item) => typeof item === "string");
}

function isErrorShape(value: unknown): value is { name: string; message: string } {
  const record = asRecord(value);
  return !!record && typeof record.name === "string" && typeof record.message === "string";
}

/**
 * 宿主发出帧的形状自检（含 hello 协议号与令牌字符串约束）。
 * 宿主理论上只发自己构造的合法帧，本函数给宿主单测与 dogfood 留一道编译期外的形状网。
 */
export function validateOutboundFrame(data: unknown, frameId: string): data is UiBridgeInbound {
  try {
    const frame = asRecord(data);
    if (!frame || frame.frameId !== frameId || frameId === "") return false;
    switch (frame.type) {
      case "warpcode:hello":
        return (
          frame.protocol === BRIDGE_PROTOCOL_VERSION &&
          typeof frame.plugin === "string" &&
          isStringRecord(frame.tokens)
        );
      case "warpcode:event":
        return typeof frame.event === "string";
      case "warpcode:command-result":
        return (
          typeof frame.requestId === "string" &&
          typeof frame.ok === "boolean" &&
          (frame.error === undefined || isErrorShape(frame.error))
        );
      default:
        return false;
    }
  } catch {
    return false;
  }
}

/**
 * pluginEvent 属主隔离判定：非 pluginEvent 帧不受属主约束直接放行；
 * pluginEvent 只在信封带合法 kind 且 plugin 严格等于本 iframe 插件名时放行，
 * 保证插件 A 的订阅流里不可能出现插件 B 的私有 UI 数据。
 */
export function filterEnvelopeForOwner(
  owner: string,
  event: string,
  payload: unknown,
): boolean {
  if (event !== "pluginEvent") return true;
  const record = asRecord(payload);
  if (!record) return false;
  return typeof record.kind === "string" && record.plugin === owner;
}

/** 构造握手帧：集中 protocol 字面量，避免宿主各处手写漂移。 */
export function buildHelloFrame(
  frameId: string,
  plugin: string,
  tokens: Record<string, string>,
): UiBridgeHelloFrame {
  return { type: "warpcode:hello", protocol: BRIDGE_PROTOCOL_VERSION, frameId, plugin, tokens };
}

/** 构造指令回程帧：成功只回 ok，失败带归一化错误名与消息（不含堆栈/路径）。 */
export function buildCommandResultFrame(
  frameId: string,
  requestId: string,
  result: { ok: true } | { ok: false; error: { name: string; message: string } },
): UiBridgeCommandResultFrame {
  return result.ok
    ? { type: "warpcode:command-result", frameId, requestId, ok: true }
    : { type: "warpcode:command-result", frameId, requestId, ok: false, error: result.error };
}
