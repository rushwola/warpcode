/**
 * 素材目录聚合（β4）：把已挂载插件模块的命名原语枚举成画布可拖拽的纯数据。
 *
 * 与 binding-synth 共用同一份模块命名空间缓存，但本模块只读、不挂载任何东西。
 * 未登记/未挂载的插件没有命名空间，自然不入素材目录——保证画布上拖得出的部件
 * 都能通过 validateBindings 的 target 检查。
 */
import type { AssemblyManifest } from "./manifest.js";
import type { ModuleNamespace } from "./binding-synth.js";

/** 素材面板条目：与 stage 规格 §6.2 的目录形状对齐。 */
export interface MaterialEntry {
  plugin: string;
  export: string;
  kind: "needle" | "segment" | "service";
  title: string;
  description?: string;
  /** 针原语的自声明 kind 与建议挂点（仅针有）。 */
  needleKind?: "observe" | "wrap" | "short-circuit" | "insert";
  suggest?: { meridian: string; point: string };
}

const PRIMITIVE_TAGS = new Set(["needle", "segment", "service"]);

/** 从单个模块命名空间识别全部命名原语；非原语导出（含 default Plugin）跳过。 */
function collectFromNamespace(plugin: string, namespace: ModuleNamespace): MaterialEntry[] {
  const entries: MaterialEntry[] = [];
  for (const [exportName, value] of Object.entries(namespace)) {
    if (typeof value !== "object" || value === null) continue;
    const record = value as Record<string, unknown>;
    const tag = record.__warpcodePrimitive;
    if (typeof tag !== "string" || !PRIMITIVE_TAGS.has(tag)) continue;
    if (typeof record.title !== "string") continue; // 描述符缺 title 视为不合格，不进目录。
    const entry: MaterialEntry = {
      plugin,
      export: exportName,
      kind: tag as MaterialEntry["kind"],
      title: record.title,
    };
    if (typeof record.description === "string") entry.description = record.description;
    if (tag === "needle") {
      if (typeof record.kind === "string") {
        entry.needleKind = record.kind as MaterialEntry["needleKind"];
      }
      const suggest = record.suggest as { meridian?: string; point?: string } | undefined;
      if (
        suggest &&
        typeof suggest.meridian === "string" &&
        typeof suggest.point === "string"
      ) {
        entry.suggest = { meridian: suggest.meridian, point: suggest.point };
      }
    }
    entries.push(entry);
  }
  return entries;
}

/**
 * 聚合素材目录。只枚举清单里 enabled 且实际已挂载（有命名空间）的插件；
 * 草稿/未挂载插件被排除，从源头杜绝拖出无法接线的部件。
 */
export function collectMaterials(
  manifest: AssemblyManifest,
  namespaces: Map<string, ModuleNamespace>,
): MaterialEntry[] {
  const enabledNames = new Set(
    manifest.plugins
      .filter((entry) => entry.enabled !== false)
      .map((entry) => {
        const separator = entry.ref.indexOf(":");
        return separator > 0 ? entry.ref.slice(separator + 1) : entry.ref;
      }),
  );
  const materials: MaterialEntry[] = [];
  for (const [plugin, namespace] of namespaces) {
    if (!enabledNames.has(plugin)) continue;
    materials.push(...collectFromNamespace(plugin, namespace));
  }
  return materials;
}
