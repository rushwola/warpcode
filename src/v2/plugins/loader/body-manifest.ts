/**
 * 人体清单类型（v2.1-L1）：一个可命名、可版本化、可分享的完整装配定义。
 *
 * 与 β4 AssemblyManifest 的关系：body 是它的超集——plugins/meridians/bindings
 * 三段的接线语义完全复用（合成插件机制不变），在此之上加人体元数据、主循环脉、
 * 元神段与人格。项目级 assembly.jsonc 在 L1 退化为对全局人体的引用。
 *
 * 本文件只放类型，形状/跨引用校验在 body-validate.ts（纯函数、零 IO）。
 */
import type {
  AssemblyBinding,
  AssemblyEntry,
  MeridianDeclaration,
} from "./manifest.js";

/** 人体依赖的外部能力声明；导入时做环境校验，不阻断落库。 */
export interface BodyRequires {
  /** 需要的 LLM provider id（对应 credentials/env 的密钥查找）。 */
  providers?: string[];
  /** 依赖的宿主外部命令（git/rg 等），导入环境缺命令时明确提示。 */
  commands?: string[];
}

/** 人格段：决定"这个人怎么说话/用哪个模型"，与能力结构分离。 */
export interface BodyPersona {
  systemPrompt?: string;
  llm?: {
    providerId: string;
    model: string;
  };
  temperature?: number;
}

/**
 * 人体经络声明：在 β4 的 name+slots 上加 loop 标记。
 * loop=true 表示主循环脉（被引擎反复跑）；其余为子经络，只能被段调用。
 * 缺省按 false 处理，主脉必须显式声明，避免"哪条成圈"靠隐式约定。
 */
export interface BodyMeridianDeclaration extends MeridianDeclaration {
  loop?: boolean;
}

/** body.jsonc 的完整形状。 */
export interface BodyManifest {
  name: string;
  /** SemVer 风格版本；与全局库目录 <name>@<version> 对应。 */
  version: string;
  author?: string;
  requires?: BodyRequires;
  /** 主循环脉名，必须存在于 meridians 且 loop=true。 */
  primaryMeridian: string;
  /** 元神段所在槽位（主脉上唯一寄宿 LLM 的段）。 */
  spiritSegment: string;
  /** 空转保护圈数上限；引擎强制，缺省由运行时填默认值。 */
  maxSteps?: number;
  /**
   * 引用的纯数据拓扑模板 id（meridian-templates.ts）。模板经络并入本人体的有效经络表，
   * 让主脉/元神段可以直接指向模板里的经络（如 standard-react 的 central）。
   * 人体自描述而不靠外部参数：装载、校验、导出三处读到同一份真相。
   */
  templates?: string[];
  meridians: BodyMeridianDeclaration[];
  plugins: AssemblyEntry[];
  bindings: AssemblyBinding[];
  persona?: BodyPersona;
}

/** 项目 assembly.jsonc 在 L1 的引用形态（取代内嵌完整三段）。 */
export interface BodyReference {
  body: string;
}
