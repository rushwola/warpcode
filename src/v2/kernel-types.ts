/**
 * 插件作者面向的公共类型桶（β4）。
 *
 * 物理上放在 kernel/ 目录**之外**，是为了守住 β4"src/v2/kernel 零 diff"硬门：
 * 本文件只是类型 import 再 re-export + 命名原语接口，不含任何运行时代码。tsconfig 的
 * `warpcode/kernel-types` 路径映射指向这里，插件的 `import type { ... }` 在
 * esbuild 转译期整句擦除，构建产物 grep 不到任何内核运行时依赖（β3 纪律延续）。
 */
import type {
  Plugin,
  PluginContext,
  Qi,
  NeedleHandler,
  NeedleKind,
  SegmentHandler,
  ServiceFactory,
  ServiceLocator,
  Awaitable,
  TurnState,
} from "./kernel/index.js";

export type {
  Plugin,
  PluginContext,
  Qi,
  NeedleHandler,
  NeedleKind,
  SegmentHandler,
  ServiceFactory,
  ServiceLocator,
  Awaitable,
  TurnState,
};

/**
 * 命名原语判别字面量（β4 清单接线素材）。
 * 素材枚举按该字段鸭子识别模块的命名导出，裸函数/默认 Plugin 不计入素材目录。
 */
export type PrimitiveKind = "needle" | "segment" | "service";

/** 针原语：handler 与内核 NeedleHandler 同签名，kind 是自声明挂载意图。 */
export interface NeedlePrimitive {
  __warpcodePrimitive: "needle";
  title: string;
  description?: string;
  kind: NeedleKind;
  /** 素材面板的建议挂点（仅展示用，不强制）。 */
  suggest?: { meridian: string; point: string };
  handler: NeedleHandler;
}

/** 段体原语：自定义经络槽位的实现。 */
export interface SegmentPrimitive {
  __warpcodePrimitive: "segment";
  title: string;
  description?: string;
  handler: SegmentHandler;
}

/** 脏腑原语：factory 与 ctx.service 的 ServiceFactory 同构，key 是默认注册键。 */
export interface ServicePrimitive {
  __warpcodePrimitive: "service";
  title: string;
  description?: string;
  key: string;
  factory: ServiceFactory<unknown>;
}

/** 三类命名原语的判别联合。 */
export type WarpPrimitive = NeedlePrimitive | SegmentPrimitive | ServicePrimitive;
