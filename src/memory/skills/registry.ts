import { truncateUtf8 } from "../episodic/size.js";
import { WarpcodeError } from "../../utils/errors.js";
import {
  MAX_SKILL_BODY_BYTES,
  SKILL_NAME_PATTERN,
  type ActiveSkill,
  type SkillDefinition,
  type SkillListEntry,
} from "./types.js";

/**
 * 技能注册表——管理技能发现后的定义，以及当前 runtime 的唯一活跃技能。
 *
 * project skill 可以覆盖同名 built-in，这是团队项目规则覆盖通用默认值的显式优先级；
 * 同来源重复注册则拒绝，避免初始化顺序意外决定结果。
 */
export class SkillRegistry {
  private readonly skills = new Map<string, SkillDefinition>();
  private activeSkill: ActiveSkill | null = null;

  /**
   * 注册一个技能定义。
   *
   * 同名覆盖只允许 `project` 覆盖 `built-in`，使项目约定可以替换通用默认值；
   * 其他重复注册通常表示初始化错误，因此直接拒绝，避免注册顺序隐式决定结果。
   */
  register(skill: SkillDefinition): void {
    assertValidSkillDefinition(skill);

    const existing = this.skills.get(skill.name);
    if (existing && !(existing.source === "built-in" && skill.source === "project")) {
      throw new WarpcodeError(
        `Skill already registered from ${existing.source}: ${skill.name}`,
      );
    }

    this.skills.set(skill.name, skill);

    // 同名定义被覆盖时，清除仍引用旧正文的活跃快照，避免列表来源与实际行为不一致。
    // 当前 bootstrap 会先完成注册再允许激活；这个分支主要防御未来的热注册场景。
    if (this.activeSkill?.name === skill.name) {
      this.activeSkill = null;
    }
  }

  /** 注册内置技能，并在类型层自动补齐固定的 built-in 来源。 */
  registerBundled(skill: Omit<SkillDefinition, "source">): void {
    this.register({ ...skill, source: "built-in" });
  }

  /** 按稳定名称查找原始技能定义；不存在时返回 undefined。 */
  find(name: string): SkillDefinition | undefined {
    return this.skills.get(name);
  }

  /**
   * 返回供 Runtime/UI 使用的技能列表快照。
   *
   * 列表刻意移除 getPrompt()，避免交互层获得正文加载能力；按名称排序则保证
   * CLI 展示和静态 system prompt 在相同输入下具有确定顺序，有利于 prompt caching。
   */
  list(): SkillListEntry[] {
    return [...this.skills.values()]
      .map((skill) => ({
        name: skill.name,
        description: skill.description,
        whenToUse: skill.whenToUse,
        userInvocable: skill.userInvocable,
        source: skill.source,
        active: skill.name === this.activeSkill?.name,
        // v0.20：资源数从 manifest 投影，供 priority=90 段展示 "(N resources)"。
        resourceCount: skill.manifest?.resources.length ?? 0,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** 获取当前活跃技能的浅拷贝，防止调用方直接修改注册表内部状态。 */
  getActive(): ActiveSkill | null {
    return this.activeSkill ? { ...this.activeSkill } : null;
  }

  /**
   * 按需加载并激活技能。
   *
   * 加载顺序是：查找定义 → 异步获取正文 → 校验正文 → UTF-8 安全截断 →
   * 构造完整快照 → 原子替换 activeSkill。只有前面步骤全部成功才更新状态，
   * 因此新技能加载失败时，原有活跃技能仍然有效。
   *
   * @param name - 要加载的技能名称
   * @param args - 为 v0.13.1 参数替换预留；v0.13 默认传空字符串
   */
  async load(name: string, args = ""): Promise<ActiveSkill> {
    const skill = this.skills.get(name);
    if (!skill) {
      throw new WarpcodeError(`Skill not found: ${name}`);
    }

    // getPrompt() 可能涉及异步读取或未来的参数展开，因此正文只在真正激活时取得。
    const prompt = await skill.getPrompt(args);
    if (typeof prompt !== "string" || prompt.trim().length === 0) {
      throw new WarpcodeError(`Skill prompt is empty: ${name}`);
    }

    // 以 UTF-8 字节数而非 JS 字符数限制正文，并保证不会截断 Unicode code point。
    const limited = truncateUtf8(prompt.trim(), MAX_SKILL_BODY_BYTES);
    const next: ActiveSkill = {
      name: skill.name,
      description: skill.description,
      whenToUse: skill.whenToUse,
      userInvocable: skill.userInvocable,
      source: skill.source,
      body: limited.value,
      truncated: limited.truncated,
      // v0.20：把定义上的 manifest 复制进活跃快照。manifest 是启动快照、运行期不变，
      // 浅拷贝即可；buildActiveSkillSection 据此追加 "Available resources" 段。
      manifest: skill.manifest,
    };

    // 最后一步才提交新状态，使整个加载过程具备失败原子性。
    this.activeSkill = next;
    return { ...next };
  }

  /**
   * 卸载当前技能并返回卸载前的快照。
   * 没有活跃技能时返回 null；重复调用是安全的幂等操作。
   */
  unload(): ActiveSkill | null {
    const previous = this.activeSkill;
    this.activeSkill = null;
    return previous ? { ...previous } : null;
  }
}

/**
 * 校验注册表接收的技能定义是否满足最小不变量。
 *
 * 这里只检查所有来源都必须遵守的字段：安全名称和非空描述。
 * Project Skill 的 frontmatter、文件类型和路径安全由发现层提前校验；
 * getPrompt() 的返回值则在真正加载技能时校验，保持注册阶段不触发正文读取。
 */
function assertValidSkillDefinition(skill: SkillDefinition): void {
  // 技能名会用于 CLI/tool 参数和项目目录名，限制为 kebab-case 可同时阻止路径穿越。
  if (!SKILL_NAME_PATTERN.test(skill.name)) {
    throw new WarpcodeError(`Invalid skill name: ${skill.name}`);
  }

  // 描述属于渐进披露第一层；缺失时模型和用户都无法判断技能用途。
  if (!skill.description.trim()) {
    throw new WarpcodeError(`Skill description is required: ${skill.name}`);
  }
}
