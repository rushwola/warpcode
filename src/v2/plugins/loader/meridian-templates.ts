/**
 * 内置经络拓扑模板（v2.1-L1）：纯数据、无代码、无信任门。
 *
 * 作用：让多个人体复用同一套经络形状，不必每个 body.jsonc 重写 name+slots。
 * 与可执行插件的本质区别——这里只有拓扑契约（名字和槽位），不含任何 handler；
 * 段体逻辑仍由插件经 bindings 提供。L1 先随平台内置，独立文件/registry 化留 L4。
 *
 * 数据来源与代码经络单点对齐（阶段 5 双路径收敛的迁移基准）：
 * - standard-react 对应 base 插件 CENTRAL_SLOTS
 * - tool-loop 对应 tool-meridian 插件 TOOL_SLOTS
 */
import type { BodyMeridianDeclaration } from "./body-manifest.js";

export interface MeridianTemplate {
  id: string;
  /** 人类可读名称，供 web 模板下拉展示。 */
  label: string;
  meridians: BodyMeridianDeclaration[];
}

/**
 * 标准 ReAct 人体主脉：六槽循环，mou 是约定的元神段（base 插件的现形状）。
 * 自定义人体可以引用它再覆写 bindings，不必重新发明槽位语义。
 */
export const STANDARD_REACT_TEMPLATE: MeridianTemplate = {
  id: "standard-react",
  label: "标准 ReAct 六段主脉",
  meridians: [
    { name: "central", loop: true, slots: ["ru", "cai", "mou", "xing", "fu", "he"] },
  ],
};

/** 工具做功回路：三槽，权限/安全针的标准挂载点。 */
export const TOOL_LOOP_TEMPLATE: MeridianTemplate = {
  id: "tool-loop",
  label: "工具脉（claim/guardedExecute/record）",
  meridians: [
    { name: "tool", loop: false, slots: ["claim", "guardedExecute", "record"] },
  ],
};

/** 模板 id → 定义；body 校验与 web 下拉都读这张表，单一真相源。 */
export const MERIDIAN_TEMPLATES: Record<string, MeridianTemplate> = Object.fromEntries(
  [STANDARD_REACT_TEMPLATE, TOOL_LOOP_TEMPLATE].map((template) => [template.id, template]),
);

/** 按 id 取模板；未知 id 返回 undefined，由调用方产出校验错误。 */
export function getMeridianTemplate(id: string): MeridianTemplate | undefined {
  return MERIDIAN_TEMPLATES[id];
}
