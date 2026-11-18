/**
 * 合成插件与 bindings 跨引用校验（β4 核心，纯加载器机制，内核零改动）。
 *
 * 装配清单的 meridians/bindings 两段在这里被翻译成一个内存插件：
 * setup 先 defineMeridian 全部配置态经络，再按 bindings 数组顺序调
 * ctx.on / ctx.segment / ctx.service。handler 全部来自已挂载 file 插件的
 * 命名导出（moduleNamespaces 缓存），合成插件本身不构建、不走信任门。
 *
 * 分两层校验：
 * - 形状层在 manifest.ts（parser，throw-first，坏清单直接拒绝加载）；
 * - 跨引用层在本文件 validateBindings（需要活的装配：插件是否在册/已挂载、
 *   命名导出是否存在、穴道是否合法），错误聚合成 issues 供画布定位。
 */
import type {
  Plugin,
  PluginContext,
  Kernel,
  NeedleHandler,
  SegmentHandler,
  ServiceFactory,
} from "../../kernel/index.js";
import { AcupointNotFoundError } from "../../kernel/errors.js";
import type {
  AssemblyBinding,
  AssemblyManifest,
  MeridianDeclaration,
} from "./manifest.js";

/** 合成插件内部名；不进用户 plugins[]，也不发 pluginLoaded（直接 kernel.mount）。 */
export const SYNTH_PLUGIN_NAME = "$assembly-bindings";

/**
 * 代码定义经络的槽位表（loader 不 import 业务插件，这里复制常量，
 * 由 binding-synth.test 与 base/tool-meridian 的真实常量交叉锁定）。
 */
export const CODE_MERIDIAN_SLOTS: Record<string, readonly string[]> = {
  central: ["ru", "cai", "mou", "xing", "fu", "he"],
  tool: ["claim", "guardedExecute", "record"],
};

/**
 * 复刻 MeridianRegistry.pointsOf 的穴道派生规则（内核该方法是私有的）：
 * 首尾 before:meridian/after:meridian + 每槽 before/after。
 * 与内核 AcupointNotFoundError 文案同源，单测锁消息一致性。
 */
export function legalAcupoints(slots: readonly string[]): string[] {
  return [
    "before:meridian",
    ...slots.flatMap((slot) => [`before:${slot}`, `after:${slot}`]),
    "after:meridian",
  ];
}

/** 单条 binding 的跨引用错误，path 指向 assembly.jsonc 的具体数组下标。 */
export interface BindingIssue {
  path: string;
  code: string;
  message: string;
}

/** 跨引用错误（保留 name 供路由按名映射，issues 供画布逐节点定位）。 */
export class BindingTargetError extends Error {
  constructor(
    readonly path: string,
    readonly code: string,
    message: string,
  ) {
    super(`${path} [${code}]：${message}`);
    this.name = "BindingTargetError";
  }
}

/** 已 import 的模块命名空间表：插件名 → 模块导出（含命名原语）。 */
export type ModuleNamespace = Record<string, unknown>;

export interface SynthContext {
  kernel: Kernel;
  /** 已挂载模块的命名空间（未挂载/信任拒绝的插件不在其中）。 */
  namespaces: Map<string, ModuleNamespace>;
  /** 清单里 enabled 的 file 插件名集合（parser 层在册判定的运行时镜像）。 */
  listedEnabled: ReadonlySet<string>;
  /** 清单声明的配置态经络。 */
  meridians: MeridianDeclaration[];
}

interface ResolvedPrimitive {
  kind: "needle" | "segment" | "service";
  /** 模块上的实际导出值（handler/impl/factory）。 */
  value: unknown;
  /** 原语自声明 kind（针），用于与 binding 记录一致性校验。 */
  declaredKind?: string;
}

/**
 * 跨引用校验：返回全部问题（不短路），空数组即通过。
 * 纯函数：只依赖传入的 context，不做 IO，node 环境可直接单测。
 */
export function validateBindings(manifest: AssemblyManifest, ctx: SynthContext): BindingIssue[] {
  const issues: BindingIssue[] = [];
  const push = (path: string, code: string, message: string): void => {
    issues.push({ path, code, message });
  };

  // 经络名 → 槽位：代码经络用常量表，配置经络用清单声明。
  const slotTable = new Map<string, readonly string[]>();
  for (const [name, slots] of Object.entries(CODE_MERIDIAN_SLOTS)) slotTable.set(name, slots);
  for (const meridian of ctx.meridians) slotTable.set(meridian.name, meridian.slots);

  manifest.bindings.forEach((binding, index) => {
    const path = `bindings[${index}]`;
    if (!ctx.listedEnabled.has(binding.plugin)) {
      push(
        `${path}.plugin`,
        "plugin_not_listed",
        `插件 "${binding.plugin}" 不在启用清单中，无法接线`,
      );
      return; // 目标都不在册，后续导出/穴道判定无意义。
    }
    const namespace = ctx.namespaces.get(binding.plugin);
    if (!namespace) {
      push(
        `${path}.plugin`,
        "plugin_not_mounted",
        `插件 "${binding.plugin}" 未挂载（可能信任被拒或构建失败），无模块可供接线`,
      );
      return;
    }
    const primitive = resolvePrimitive(namespace, binding.export);
    if (!primitive) {
      push(
        `${path}.export`,
        "export_missing",
        `插件 "${binding.plugin}" 没有命名导出 "${binding.export}"`,
      );
      return;
    }
    if (primitive.kind !== binding.type) {
      push(
        `${path}.type`,
        "primitive_kind_mismatch",
        `导出 "${binding.export}" 是 ${primitive.kind} 原语，不能用作 ${binding.type} 接线`,
      );
      return;
    }

    if (binding.type === "needle") {
      if (primitive.declaredKind && primitive.declaredKind !== binding.kind) {
        push(
          `${path}.kind`,
          "primitive_kind_mismatch",
          `针原语自声明 kind=${primitive.declaredKind}，与清单记录 ${binding.kind} 不一致`,
        );
      }
      const slots = slotTable.get(binding.meridian);
      if (!slots) {
        push(
          `${path}.meridian`,
          "meridian_unknown",
          `经络 "${binding.meridian}" 未定义；已定义：[${[...slotTable.keys()].join(", ")}]`,
        );
      } else if (!legalAcupoints(slots).includes(binding.point)) {
        // 文案对齐内核 AcupointNotFoundError，让两侧报错读起来是同一套词汇。
        push(
          `${path}.point`,
          "acupoint_illegal",
          new AcupointNotFoundError(binding.meridian, binding.point, legalAcupoints(slots)).message,
        );
      }
    }

    if (binding.type === "segment") {
      const slots = slotTable.get(binding.meridian);
      if (!slots) {
        push(
          `${path}.meridian`,
          "meridian_unknown",
          `经络 "${binding.meridian}" 未定义；已定义：[${[...slotTable.keys()].join(", ")}]`,
        );
      } else if (!slots.includes(binding.slot)) {
        push(
          `${path}.slot`,
          "slot_illegal",
          `经络 "${binding.meridian}" 没有槽位 "${binding.slot}"；合法槽位：[${slots.join(", ")}]`,
        );
      }
    }
  });

  // 同槽位多条 segment、同 key 多条 service：清单内重复（parser 不掌握拓扑，这里判）。
  const segmentSlots = new Set<string>();
  const serviceKeys = new Set<string>();
  for (const binding of manifest.bindings) {
    if (binding.type === "segment") {
      const token = `${binding.meridian}.${binding.slot}`;
      if (segmentSlots.has(token)) {
        push(
          `bindings`,
          "duplicate_segment",
          `槽位 ${token} 已被一条 segment 接线占用，同槽位不允许两条段体`,
        );
      }
      segmentSlots.add(token);
    }
    if (binding.type === "service") {
      if (serviceKeys.has(binding.key)) {
        push(`bindings`, "duplicate_service", `脏腑 key "${binding.key}" 被多条 service 接线注册`);
      }
      serviceKeys.add(binding.key);
    }
  }
  return issues;
}

/** 鸭子识别命名原语：带 __warpcodePrimitive 判别字面量的导出；裸函数暂不识别。 */
function resolvePrimitive(namespace: ModuleNamespace, exportName: string): ResolvedPrimitive | null {
  const candidate = namespace[exportName];
  if (typeof candidate !== "object" || candidate === null) return null;
  const record = candidate as Record<string, unknown>;
  const tag = record.__warpcodePrimitive;
  if (tag !== "needle" && tag !== "segment" && tag !== "service") return null;
  return {
    kind: tag,
    value: tag === "service" ? record.factory : tag === "segment" ? record.handler : record.handler,
    declaredKind: typeof record.kind === "string" ? record.kind : undefined,
  };
}

export interface SynthDeps {
  kernel: Kernel;
  namespaces: Map<string, ModuleNamespace>;
  listedEnabled: ReadonlySet<string>;
  manifest: AssemblyManifest;
  /** 单条接线失败时投影错误（不阻断其余接线）。 */
  onBindingError: (issue: BindingIssue) => void;
}

/**
 * 构造合成插件。setup 顺序即规格 §6.3：先全部 defineMeridian，再按数组序翻译。
 * 调用方负责先用 validateBindings 拦致命错误；单条执行期异常经 onBindingError 投影，
 * 保证一条坏接线不拖垮其余装配。
 */
export function createAssemblyBindingsPlugin(deps: SynthDeps): Plugin {
  const { manifest, namespaces, listedEnabled, kernel } = deps;
  return {
    name: SYNTH_PLUGIN_NAME,
    setup(ctx: PluginContext) {
      // 1. 配置态经络先于任何接线定义；central 等代码经络不在此重复定义（parser 已拦）。
      for (const meridian of manifest.meridians) {
        ctx.defineMeridian(meridian.name, [...meridian.slots]);
      }

      const synthCtx: SynthContext = {
        kernel,
        namespaces,
        listedEnabled,
        meridians: manifest.meridians,
      };
      const issues = validateBindings(manifest, synthCtx);
      for (const issue of issues) deps.onBindingError(issue);
      // 有跨引用问题时跳过执行期注册：坏接线引用的模块/穴道不存在，注册只会再抛一次。
      if (issues.length > 0) return;

      // 2. 按数组顺序翻译为内核注册动词，洋葱挂载序即清单顺序。
      manifest.bindings.forEach((binding, index) => {
        try {
          translateBinding(ctx, binding, namespaces);
        } catch (error) {
          deps.onBindingError({
            path: `bindings[${index}]`,
            code: "register_failed",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      });
    },
  };
}

/** 单条 binding → 内核注册动词；handler 从命名空间的原语描述符取。 */
function translateBinding(
  ctx: PluginContext,
  binding: AssemblyBinding,
  namespaces: Map<string, ModuleNamespace>,
): void {
  const namespace = namespaces.get(binding.plugin);
  if (!namespace) throw new BindingTargetError(`bindings`, "plugin_not_mounted", binding.plugin);
  const primitive = resolvePrimitive(namespace, binding.export);
  if (!primitive) {
    throw new BindingTargetError(`bindings`, "export_missing", binding.export);
  }
  if (binding.type === "needle") {
    ctx.on(binding.meridian, binding.point, { kind: binding.kind }, primitive.value as NeedleHandler);
  } else if (binding.type === "segment") {
    ctx.segment(binding.meridian, binding.slot, primitive.value as SegmentHandler);
  } else {
    ctx.service(binding.key, primitive.value as ServiceFactory<unknown>);
  }
}
