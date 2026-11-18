/**
 * 画布即时校验（β4，纯函数）。边界规则五 b 禁止 client 引 loader，
 * 这里复制 binding-synth 的穴道派生规则做前端即时反馈；服务端
 * loader.validateProspective 是唯一权威，保存时以它的判定为准（双源漂移由
 * plugin-files 同源测试与本文件的常量副本共同站岗）。
 */
import type { CanvasBinding, CanvasMeridian } from "./binding-diff.js";

/** 代码经络槽位副本（真身是 loader/binding-synth.ts 的 CODE_MERIDIAN_SLOTS）。 */
export const CODE_MERIDIAN_SLOTS: Record<string, readonly string[]> = {
  central: ["ru", "cai", "mou", "xing", "fu", "he"],
  tool: ["claim", "guardedExecute", "record"],
};

/** 与内核 MeridianRegistry.pointsOf 同规则：首尾两穴道 + 每槽 before/after。 */
export function legalAcupoints(slots: readonly string[]): string[] {
  return [
    "before:meridian",
    ...slots.flatMap((slot) => [`before:${slot}`, `after:${slot}`]),
    "after:meridian",
  ];
}

export interface CanvasIssue {
  path: string;
  code: string;
  message: string;
}

/**
 * 客户端轻量校验：只判本地可确定的形状/穴道/重复问题。
 * 跨引用（插件是否挂载、导出是否存在）留待服务端权威校验返回。
 */
export function validateCanvasDraft(input: {
  meridians: CanvasMeridian[];
  bindings: CanvasBinding[];
}): CanvasIssue[] {
  const issues: CanvasIssue[] = [];
  const slotTable = new Map<string, readonly string[]>();
  for (const [name, slots] of Object.entries(CODE_MERIDIAN_SLOTS)) slotTable.set(name, slots);
  for (const meridian of input.meridians) slotTable.set(meridian.name, meridian.slots);

  const segmentSlots = new Set<string>();
  const serviceKeys = new Set<string>();

  input.bindings.forEach((binding, index) => {
    const path = `bindings[${index}]`;
    if (binding.type === "needle") {
      const slots = slotTable.get(binding.meridian);
      if (!slots) {
        issues.push({ path: `${path}.meridian`, code: "meridian_unknown", message: `经络 "${binding.meridian}" 未定义` });
      } else if (!legalAcupoints(slots).includes(binding.point)) {
        issues.push({ path: `${path}.point`, code: "acupoint_illegal", message: `穴道 "${binding.point}" 非法` });
      }
    }
    if (binding.type === "segment") {
      const slots = slotTable.get(binding.meridian);
      if (!slots) {
        issues.push({ path: `${path}.meridian`, code: "meridian_unknown", message: `经络 "${binding.meridian}" 未定义` });
      } else if (!slots.includes(binding.slot)) {
        issues.push({ path: `${path}.slot`, code: "slot_illegal", message: `槽位 "${binding.slot}" 非法` });
      }
      const token = `${binding.meridian}.${binding.slot}`;
      if (segmentSlots.has(token)) issues.push({ path, code: "duplicate_segment", message: `槽位 ${token} 重复` });
      segmentSlots.add(token);
    }
    if (binding.type === "service") {
      if (serviceKeys.has(binding.key)) issues.push({ path, code: "duplicate_service", message: `脏腑 key "${binding.key}" 重复` });
      serviceKeys.add(binding.key);
    }
  });
  return issues;
}
