/**
 * 人体清单校验（v2.1-L1）：拓扑两条不变量 + 引用闭合 + 基础形状。
 *
 * 纯函数、零 IO，node 环境直接单测；错误统一 {path,code,message} JSON 指针，
 * 与 binding-synth 的 BindingIssue 同构，web 画布可定位到具体节点。
 * 跨引用（插件是否挂载、导出是否存在）属于运行时校验，仍归 binding-synth，
 * 本模块只保证 body 自身声明自洽——导入期就能拒绝坏包，不必等到装载。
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

/** 合法槽位名：字母数字与 -_，点号留给完整穴道（meridian.slot），槽位本身不含点。 */
const SLOT_PATTERN = /^[a-z0-9][a-z0-9_-]*$/i;

/**
 * 校验人体清单。
 * @param body 待校验清单
 * @param templateIds 本 body 引用的拓扑模板 id（其经络并入可用经络表）
 * @returns 全部问题；空数组即通过（不短路，一次报全）
 */
export function validateBody(
  body: BodyManifest,
  templateIds: readonly string[] = [],
): BodyIssue[] {
  const issues: BodyIssue[] = [];
  const push = (path: string, code: string, message: string): void => {
    issues.push({ path, code, message });
  };

  validateMeta(body, push);
  const slotTable = validateMeridians(body, push);
  validateInvariants(body, slotTable, push);
  validateBindingsClosure(body, slotTable, templateIds, push);
  validatePersona(body, push);

  return issues;
}

/** 元数据：name/version 是全局人体库的定位键，必须安全且非空。 */
function validateMeta(
  body: BodyManifest,
  push: (path: string, code: string, message: string) => void,
): void {
  if (typeof body.name !== "string" || !SAFE_NAME_PATTERN.test(body.name)) {
    push("name", "bad_name", `人体名必须匹配 ${SAFE_NAME_PATTERN}，收到 "${String(body.name)}"`);
  }
  if (typeof body.version !== "string" || body.version.trim() === "") {
    push("version", "bad_version", "version 必须是非空字符串（建议 SemVer）");
  }
}

/**
 * 经络声明校验，返回 经络名 → 槽位表 供后续不变量/闭合判定复用。
 * 名字唯一且安全、槽位非空且不重复、槽位命名合法。
 */
function validateMeridians(
  body: BodyManifest,
  push: (p: string, c: string, m: string) => void,
): Map<string, readonly string[]> {
  const table = new Map<string, readonly string[]>();
  const seen = new Set<string>();

  body.meridians.forEach((meridian, index) => {
    const path = `meridians[${index}]`;
    if (typeof meridian.name !== "string" || !SAFE_NAME_PATTERN.test(meridian.name)) {
      push(`${path}.name`, "bad_meridian_name", `经络名非法："${String(meridian.name)}"`);
      return;
    }
    if (seen.has(meridian.name)) {
      push(`${path}.name`, "duplicate_meridian", `经络名 "${meridian.name}" 重复`);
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
  slotTable: Map<string, readonly string[]>,
  push: (p: string, c: string, m: string) => void,
): void {
  const primary = body.primaryMeridian;
  const primaryEntry = body.meridians.find((m) => m.name === primary);

  if (!primaryEntry) {
    push("primaryMeridian", "primary_not_found", `主循环脉 "${primary}" 不在 meridians 声明中`);
    return; // 后续主脉相关判定无意义。
  }
  if (primaryEntry.loop !== true) {
    push("primaryMeridian", "primary_not_loop", `主循环脉 "${primary}" 必须显式声明 loop: true`);
  }

  // 只允许主脉成圈：多条 loop 会让"哪个 turn 状态机在跑"失去唯一归属。
  body.meridians.forEach((meridian, index) => {
    if (meridian.name !== primary && meridian.loop === true) {
      push(`meridians[${index}].loop`, "multiple_loops", `只有主脉能成圈，子经络 "${meridian.name}" 不得声明 loop: true`);
    }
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
 * 闭合性：binding 引用的经络必须在本 body 或其拓扑模板里存在。
 * 穴道/槽位合法性的完整矩阵由 binding-synth 在装载期复核（它还掌握代码经络表）。
 */
function validateBindingsClosure(
  body: BodyManifest,
  slotTable: Map<string, readonly string[]>,
  templateIds: readonly string[],
  push: (p: string, c: string, m: string) => void,
): void {
  // 模板经络并入可用表（仅用于存在性判定，不回写 body）。
  const available = new Map(slotTable);
  for (const id of templateIds) {
    const template = MERIDIAN_TEMPLATES[id];
    if (!template) {
      push("meridianTemplates", "unknown_template", `引用了不存在的拓扑模板 "${id}"`);
      continue;
    }
    for (const meridian of template.meridians) {
      available.set(meridian.name, meridian.slots);
    }
  }

  body.bindings.forEach((binding, index) => {
    const path = `bindings[${index}]`;
    // service binding 只注册脏腑、不挂经络，没有 meridian 字段，跳过闭合判定。
    if (binding.type === "service") return;
    const meridianName = binding.meridian;
    if (!available.has(meridianName)) {
      push(
        `${path}.meridian`,
        "meridian_unknown",
        `接线引用的经络 "${meridianName}" 既不在 body 声明也不在引用模板中`,
      );
    }
  });
}

/** persona 形状：可选，但写了就要有最小可用的模型定位。 */
function validatePersona(
  body: BodyManifest,
  push: (p: string, c: string, m: string) => void,
): void {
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

/** 类型守卫：让 BodyMeridianDeclaration 的循环约束在调用处可读。 */
export function isLoopMeridian(meridian: BodyMeridianDeclaration): boolean {
  return meridian.loop === true;
}
