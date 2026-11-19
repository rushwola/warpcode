/**
 * tool-meridian 插件：α3 的做功回路机制本体。
 *
 * 装配资源（全部走 α1 内核原语，内核零改动）：
 * 1. 注册 "tools" 注册表脏腑——`tool:*` 服务的枚举视图（registry.ts）；
 * 2. defineMeridian 声明工具脉三槽拓扑 claim / guardedExecute / record，
 *    六个穴道（before/after × 3）自动派生，权限针挂 before:guardedExecute、
 *    安全针挂 after:guardedExecute；
 * 3. 三根针：权限经（short-circuit）、安全 after 针（wrap，脱敏/截断）、
 *    中脉 before:cai 目录针（insert，双轨投影的消息轨）；
 * 4. replaceSegment 接管中脉 xing 槽位——外围针栈保留，插件卸载后 α2 占位段自动复出
 *    （meridian.ts 的 Disposer 只在当前段体仍是自己时还原前任）。
 *
 * 本插件不提供任何具体工具：read_file/bash 是独立插件（M6），DIY 用户挂自己的
 * `tool:<name>` 服务即可被本机制自动发现，这是"平台交付机制而非工具集"的身份纪律。
 */
import type { Kernel, Plugin, SegmentHandler } from "../../kernel/index.js";
import type { PermissionRequester } from "../loader/trust.js";
import { createCatalogNeedle } from "./needles/catalog.js";
import { createPermissionNeedle } from "./needles/permission.js";
import { createSafetyNeedle, safetyNeedlePrimitive } from "./needles/safety.js";
import { createToolRegistryZang } from "./registry.js";
import { claimSegment } from "./segments/claim.js";
import { guardedExecuteSegment } from "./segments/guarded-execute.js";
import { recordSegment } from "./segments/record.js";
import { TOOL_MERIDIAN } from "./types.js";
import { createXingBridge } from "./xing-bridge.js";

/** 工具脉三槽拓扑：认领 → 受防护执行 → 记录。as const 锁定槽位字面量。 */
export const TOOL_SLOTS = ["claim", "guardedExecute", "record"] as const;

/**
 * 中脉名字面量，与 base 插件的 CENTRAL_MERIDIAN 保持一致；刻意本地重复而不跨插件
 * import（同 turn-runner 的约定）：插件之间只经内核契约耦合，不共享代码符号。
 */
const CENTRAL_MERIDIAN = "central";

export interface ToolMeridianOptions {
  /** 驱动级句柄：registry 枚举与桥接段嵌套跑脉都经它，不经脏腑查找。 */
  kernel: Kernel;
  /**
   * 权限询问网关：与 loader 拿到的是同一个 PermissionGate 实例（runtime 组合根保证）。
   * 权限经是工具脉自带的安全地板，故它是必选项——不提供权限机制的工具脉不是合法装配。
   */
  permission: PermissionRequester;
  /** 测试用：权限超时判定阈值覆盖（生产缺省 5 分钟，见 needles/permission.ts）。 */
  permissionTimeoutMs?: number;
}

export function createToolMeridianPlugin(options: ToolMeridianOptions): Plugin {
  return {
    name: "tool-meridian",
    setup(ctx) {
      // registry 闭包持 kernel，构造期无脏腑依赖：显式 inject: [] 自文档化。
      ctx.service("tools", createToolRegistryZang(options.kernel), { inject: [] });

      ctx.defineMeridian(TOOL_MERIDIAN, [...TOOL_SLOTS]);

      // 段体收窄在 ToolTurnQi（工具脉气视图），内核段槽只认泛型 Qi，cast 收口在绑定处。
      const bind = (slot: (typeof TOOL_SLOTS)[number], impl: SegmentHandler): void => {
        ctx.segment(TOOL_MERIDIAN, slot, impl);
      };
      bind("claim", claimSegment);
      bind("guardedExecute", guardedExecuteSegment);
      bind("record", recordSegment);

      // 权限经：guardedExecute 的 before 穴道、short-circuit 语义。
      // 拒绝时针自带收口（outcome + results + Finished 事件），不调 next()，
      // 段体与 record 被跳过而 transcript 配对仍然完整。安全默认与机制同包交付，不外包 DIY。
      ctx.on(
        TOOL_MERIDIAN,
        "before:guardedExecute",
        { kind: "short-circuit" },
        createPermissionNeedle({
          permission: options.permission,
          ...(options.permissionTimeoutMs !== undefined
            ? { permissionTimeoutMs: options.permissionTimeoutMs }
            : {}),
        }),
      );

      // 安全针：guardedExecute 的 after 穴道、wrap 语义。脱敏/截断在 record 收口
      // 与 fu 折回之前完成，DIY 工具自动受保护（机制细节见 needles/safety.ts 头注）。
      ctx.on(TOOL_MERIDIAN, "after:guardedExecute", { kind: "wrap" }, createSafetyNeedle());

      // 目录针：中脉裁段的 before 穴道、insert 语义。工具目录作为 system 消息进
      // 消息轨（红线 6），与 mou 段的协议轨 tools 透传构成双轨投影。
      ctx.on(CENTRAL_MERIDIAN, "before:cai", { kind: "insert" }, createCatalogNeedle());

      // 接管中脉行段：α2 占位段成为卸载后的复出兜底，而不是被删除。
      ctx.replaceSegment("central", "xing", createXingBridge(options.kernel));
    },
  };
}

// β4：把安全针命名原语透出模块命名空间，经内置 thunk 的 module 缓存进素材目录。
export { safetyNeedlePrimitive };
