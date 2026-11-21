/**
 * 人体清单校验（v2.1-L1）：拓扑两条不变量 + 引用闭合 + 基础形状。
 *
 * 纯函数、零 IO，node 环境直接单测；错误统一 {path,code,message} JSON 指针，
 * 与 binding-synth 的 BindingIssue 同构，web 画布可定位到具体节点。
 * 跨引用（插件是否挂载、导出是否存在）属于运行时校验，仍归 binding-synth，
 * 本模块只保证 body 自身声明自洽——导入期就能拒绝坏包，不必等到装载。
 *
 * 有效经络表 = 引用模板的经络 ∪ 人体自己声明的经络。主脉/元神段/接线闭合都基于它判定，
 * 因此"主脉直接来自 standard-react 模板"是合法写法，不必在 body 里重复抄一遍槽位。
 */
import { SAFE_NAME_PATTERN } from "./manifest.js";
import type { BodyManifest, BodyMeridianDeclaration } from "./body-manifest.js";
import { MERIDIAN_TEMPLATES } from "./meridian-templates.js";

export interface BodyIssue {
  /** JSON 指针风格路径，如 meridians[0].slots。 */
  path: string;
  code: string;
  message: string;
}

type Push = (path: string, code: string, message: string) => void;

/** 合法槽位名：字母数字与 -_，点号留给完整穴道（meridian.slot），槽位本身不含点。 */
const SLOT_PATTERN = /^[a-z0-9][a-z0-9_-]*$/i;

/**
 * 展开人体的有效经络表：模板经络在前、人体自己声明在后（声明顺序即定义顺序）。
 * 装载投影（body-project）与校验共用，避免两处各算一遍而漂移。
 *
 * @param extraTemplateIds 调用方额外指定的模板（兼容 stage 3 的外部参数用法）
 * @returns meridians 有效经络表；unknown 是找不到的模板 id（由校验转成错误）；
 *          templateDefiners 是 经络名 → 代码定义它的内置插件 ref（仅模板带 definedBy 的经络），
 *          投影据此判断"定义者已挂载则跳过，避免重名定义"。
 */
export function expandMeridians(
  body: Pick<BodyManifest, "templates" | "meridians">,
  extraTemplateIds: readonly string[] = [],
): {
  meridians: BodyMeridianDeclaration[];
  unknown: string[];
  templateDefiners: Map<string, string>;
} {
  const ids = [...new Set([...(body.templates ?? []), ...extraTemplateIds])];
  const meridians: BodyMeridianDeclaration[] = [];
  const unknown: string[] = [];
  const templateDefiners = new Map<string, string>();
  for (const id of ids) {
    const template = MERIDIAN_TEMPLATES[id];
    if (!template) {
      unknown.push(id);
      continue;
    }
    meridians.push(...template.meridians);
    if (template.definedBy) {
      for (const meridian of template.meridians) templateDefiners.set(meridian.name, template.definedBy);
    }
  }
  meridians.push(...body.meridians);
  return { meridians, unknown, templateDefiners };
}

/**
 * 校验人体清单。
 * @param body 待校验清单
 * @param templateIds 额外引用的拓扑模板 id（与 body.templates 取并集）
 * @returns 全部问题；空数组即通过（不短路，一次报全）
 */
export function validateBody(
  body: BodyManifest,
  templateIds: readonly string[] = [],
): BodyIssue[] {
  const issues: BodyIssue[] = [];
  const push: Push = (path, code, message) => {
    issues.push({ path, code, message });
  };

  const { meridians: effective, unknown } = expandMeridians(body, templateIds);
  for (const id of unknown) {
    push("templates", "unknown_template", `引用了不存在的拓扑模板 "${id}"`);
  }

  validateMeta(body, push);
  const slotTable = validateMeridians(body, effective, push);
  validateInvariants(body, effective, slotTable, push);
  validateBindingsClosure(body, slotTable, push);
  validatePersona(body, push);

  return issues;
}

/** 元数据：name/version 是全局人体库的定位键，必须安全且非空。 */
function validateMeta(body: BodyManifest, push: Push): void {
  if (typeof body.name !== "string" || !SAFE_NAME_PATTERN.test(body.name)) {
    push("name", "bad_name", `人体名必须匹配 ${SAFE_NAME_PATTERN}，收到 "${String(body.name)}"`);
  }
  if (typeof body.version !== "string" || body.version.trim() === "") {
    push("version", "bad_version", "version 必须是非空字符串（建议 SemVer）");
  }
}

/**
 * 经络声明校验，返回 有效经络名 → 槽位表 供后续不变量/闭合判定复用。
 * 逐条检查的是人体自己声明的经络（路径指向 body.meridians[i]）；模板经络是平台内置的
 * 可信数据，只并入表、不重复校验，但声明与模板同名会被判重（两个定义源会冲突）。
 */
function validateMeridians(
  body: BodyManifest,
  effective: BodyMeridianDeclaration[],
  push: Push,
): Map<string, readonly string[]> {
  const table = new Map<string, readonly string[]>();
  const seen = new Set<string>();

  // 模板经络先入表占位：它们排在 effective 前部，数量 = effective 总数 - 自声明数。
  const templateCount = effective.length - body.meridians.length;
  for (const meridian of effective.slice(0, templateCount)) {
    seen.add(meridian.name);
    table.set(meridian.name, meridian.slots);
  }

  body.meridians.forEach((meridian, index) => {
    const path = `meridians[${index}]`;
    if (typeof meridian.name !== "string" || !SAFE_NAME_PATTERN.test(meridian.name)) {
      push(`${path}.name`, "bad_meridian_name", `经络名非法："${String(meridian.name)}"`);
      return;
    }
    if (seen.has(meridian.name)) {
      push(`${path}.name`, "duplicate_meridian", `经络名 "${meridian.name}" 重复（含与引用模板同名）`);
      return;
    }
    seen.add(meridian.name);

    const slots = meridian.slots;
    if (!Array.isArray(slots) || slots.length === 0) {
      push(`${path}.slots`, "empty_slots", `经络 "${meridian.name}" 至少需要一个槽位`);
      table.set(meridian.name, []);
      return;
    }
    const slotSeen = new Set<string>();
    for (const slot of slots) {
      if (typeof slot !== "string" || !SLOT_PATTERN.test(slot)) {
        push(`${path}.slots`, "bad_slot", `槽位名非法："${String(slot)}"`);
      } else if (slotSeen.has(slot)) {
        push(`${path}.slots`, "duplicate_slot", `经络 "${meridian.name}" 槽位 "${slot}" 重复`);
      }
      slotSeen.add(slot);
    }
    table.set(meridian.name, slots);
  });

  return table;
}

/** 两条拓扑不变量：主脉存在且唯一成圈、元神段是主脉上的真实槽位。 */
function validateInvariants(
  body: BodyManifest,
  effective: BodyMeridianDeclaration[],
  slotTable: Map<string, readonly string[]>,
  push: Push,
): void {
  const primary = body.primaryMeridian;
  const primaryEntry = effective.find((m) => m.name === primary);

  if (!primaryEntry) {
    push("primaryMeridian", "primary_not_found", `主循环脉 "${primary}" 不在 meridians 声明或引用模板中`);
    return; // 后续主脉相关判定无意义。
  }
  if (primaryEntry.loop !== true) {
    push("primaryMeridian", "primary_not_loop", `主循环脉 "${primary}" 必须显式声明 loop: true`);
  }

  // 只允许主脉成圈：多条 loop 会让"哪个 turn 状态机在跑"失去唯一归属。
  effective.forEach((meridian) => {
    if (meridian.name === primary || meridian.loop !== true) return;
    const declaredIndex = body.meridians.indexOf(meridian);
    push(
      declaredIndex >= 0 ? `meridians[${declaredIndex}].loop` : "templates",
      "multiple_loops",
      `只有主脉能成圈，子经络 "${meridian.name}" 不得声明 loop: true`,
    );
  });

  const spirit = body.spiritSegment;
  const primarySlots = slotTable.get(primary) ?? [];
  if (typeof spirit !== "string" || !primarySlots.includes(spirit)) {
    push(
      "spiritSegment",
      "spirit_not_on_primary",
      `元神段 "${String(spirit)}" 必须是主脉 "${primary}" 上的槽位（可选：${primarySlots.join(", ")}）`,
    );
  }
}

/**
 * 闭合性：binding 引用的经络必须在有效经络表（人体声明 ∪ 模板）里存在。
 * 穴道/槽位合法性的完整矩阵由 binding-synth 在装载期复核（它还掌握代码经络表）。
 */
function validateBindingsClosure(
  body: BodyManifest,
  slotTable: Map<string, readonly string[]>,
  push: Push,
): void {
  body.bindings.forEach((binding, index) => {
    const path = `bindings[${index}]`;
    // service binding 只注册脏腑、不挂经络，没有 meridian 字段，跳过闭合判定。
    if (binding.type === "service") return;
    if (!slotTable.has(binding.meridian)) {
      push(
        `${path}.meridian`,
        "meridian_unknown",
        `接线引用的经络 "${binding.meridian}" 既不在 body 声明也不在引用模板中`,
      );
    }
  });
}

/** persona 形状：可选，但写了就要有最小可用的模型定位。 */
function validatePersona(body: BodyManifest, push: Push): void {
  const persona = body.persona;
  if (!persona) return;
  if (persona.llm) {
    if (!persona.llm.providerId) {
      push("persona.llm.providerId", "bad_persona_llm", "人格指定 llm 时 providerId 不能为空");
    }
    if (!persona.llm.model) {
      push("persona.llm.model", "bad_persona_llm", "人格指定 llm 时 model 不能为空");
    }
  }
  if (persona.temperature !== undefined) {
    if (typeof persona.temperature !== "number" || persona.temperature < 0 || persona.temperature > 2) {
      push("persona.temperature", "bad_temperature", "temperature 必须是 0-2 之间的数字");
    }
  }
}

/** 便捷判定：无问题即合法。 */
export function isValidBody(body: BodyManifest, templateIds: readonly string[] = []): boolean {
  return validateBody(body, templateIds).length === 0;
}
