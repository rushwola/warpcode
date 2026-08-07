/**
 * v0.13 Skills 的领域类型。
 *
 * SkillDefinition 只描述一个可加载技能；完整正文只有激活时才读取并保存到
 * ActiveSkill，避免启动时把所有专项知识都展开到内存和 system prompt 中。
 *
 * v0.20 扩展：SkillDefinition / ActiveSkill 携带可选 manifest（附属资源清单），
 * SkillListEntry 携带 resourceCount 供 priority=90 段展示 "(N resources)"。
 * manifest 仅对带多文件资源的 project skill 非空；bundled skill 与 v0.13 风格
 * 技能为 undefined / 0，行为完全不变。
 */

import type { SkillManifest } from "./project/manifest.js";

export type SkillSource = "built-in" | "project";

/** 单个技能正文的最大 UTF-8 字节数。 */
export const MAX_SKILL_BODY_BYTES = 16_000;

/** 技能目录名同时也是 CLI 和 tool 使用的稳定标识。 */
export const SKILL_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

export interface SkillDefinition {
  /** `/skill <name>` 和 skill tool 使用的 kebab-case 名称。 */
  name: string;
  /** 渐进披露第一层展示的简短描述。 */
  description: string;
  /** 教育模型何时应加载该技能。 */
  whenToUse?: string;
  /** 用户能否通过 CLI 直接激活；false 不限制模型经权限确认后加载。 */
  userInvocable: boolean;
  /** 内置或项目来源。 */
  source: SkillSource;
  /** 按需取得完整正文；args 为 v0.13.1 参数替换预留。 */
  getPrompt(args: string): Promise<string>;
  /**
   * v0.20：附属资源清单。仅对带多文件资源的 project skill 非空（由 discover 阶段
   * 扫描 references/templates/examples/scripts 构建）；bundled skill 与无资源
   * project skill 为 undefined。运行期不变，属启动快照。
   */
  manifest?: SkillManifest;
}

/** 已经读取、校验并截断后的活跃技能快照。 */
export interface ActiveSkill {
  /** 当前活跃技能的稳定名称，用于标题、事件和状态查询。 */
  name: string;
  /** 技能的简短说明，保留在快照中供 Runtime/UI 展示。 */
  description: string;
  /** 建议使用场景，保留原始定义的渐进披露信息。 */
  whenToUse?: string;
  /** 是否允许用户通过 CLI 直接激活该技能。 */
  userInvocable: boolean;
  /** 技能来源，用于标识内置规则或项目覆盖规则。 */
  source: SkillSource;
  /** 已按需读取并完成大小限制的技能正文，将注入 priority=300 的 system prompt 段。 */
  body: string;
  /** 正文是否因超过 16KB 上限而被截断，供 prompt 添加警告。 */
  truncated: boolean;
  /**
   * v0.20：附属资源清单；与 SkillDefinition.manifest 同源，激活时由 registry
   * 从定义复制进活跃快照。bundled skill 与无资源技能为 undefined。
   * buildActiveSkillSection 据此决定是否追加 "Available resources" 段。
   */
  manifest?: SkillManifest;
}

/** Runtime/UI 使用的技能列表快照，不暴露加载函数。 */
export interface SkillListEntry {
  /** 技能的稳定标识，用于 CLI 命令、状态展示和列表项关联。 */
  name: string;
  /** 面向用户和模型展示的简短能力说明，不包含完整技能正文。 */
  description: string;
  /** 建议使用该技能的任务场景，供模型判断是否需要主动加载。 */
  whenToUse?: string;
  /** 是否允许用户通过 `/skill <name>` 直接加载。 */
  userInvocable: boolean;
  /** 技能来源，用于展示并解释同名技能的覆盖关系。 */
  source: SkillSource;
  /** 当前是否为唯一活跃技能，供 CLI/UI 标记状态。 */
  active: boolean;
  /**
   * v0.20：附属资源数量，用于 priority=90 段追加 "(N resources)"。
   * 无 manifest 时为 0；由 registry.list() 从 manifest.resources.length 投影。
   */
  resourceCount: number;
}
