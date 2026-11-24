/**
 * 平台内置人体模板（v2.1-L1）：人体库的两个初始起点，取代 v2.0 的"隐式默认装配"。
 *
 * - builtin-body：与 v2.0 默认七件套严格同源——用户第一次拥有"开箱就能跑带工具 turn"的人体；
 * - empty-body：真正的从零起点，只带运行时地板（core-zang + turn-runner）与一条空主脉。
 *
 * 模板是只读的：用户"复制"出同内容的新人体再改，模板本身永不被改写。
 * 本文件不 import loader/index（它 import 本文件的上游），默认七件套 ref 在此单点登记，
 * 由测试断言与 DEFAULT_ASSEMBLY_REFS 同源，防止两处漂移。
 */
import type { BodyManifest } from "./body-manifest.js";

/** 与 loader/index.ts 的 DEFAULT_ASSEMBLY_REFS 严格同序同源（由单测锁定）。 */
export const BUILTIN_BODY_PLUGIN_REFS = [
  "builtin:core-zang",
  "builtin:base",
  "builtin:tool-meridian",
  "builtin:tool-read-file",
  "builtin:tool-bash",
  "builtin:observability",
  "builtin:turn-runner",
] as const;

export interface BodyTemplateInfo {
  id: "builtin-body" | "empty-body";
  label: string;
  description: string;
}

export const BODY_TEMPLATES: BodyTemplateInfo[] = [
  {
    id: "builtin-body",
    label: "内置人体",
    description: "七个内置插件：开箱即可跑带工具（读文件/bash）的对话，观测齐全。适合先体验再改造。",
  },
  {
    id: "empty-body",
    label: "空人体（从零开始）",
    description: "只带运行时地板（core-zang + turn-runner）和一条空主脉，一个插件都没有，由你自己定义一切。",
  },
];

/**
 * 以给定名字/版本实例化模板，返回可直接 saveManifest 的人体。
 * 名字版本由调用方决定（用户复制模板时自己命名），模板内容本身不含身份。
 * 入参收 string（runtime barrel 的形状），未知 id 显式报错，不静默落到默认分支。
 */
export function instantiateBodyTemplate(
  id: string,
  identity: { name: string; version: string },
): BodyManifest {
  if (id !== "builtin-body" && id !== "empty-body") {
    throw new Error(`未知人体模板："${id}"（可选：${BODY_TEMPLATES.map((t) => t.id).join(", ")}）`);
  }
  if (id === "builtin-body") {
    return {
      ...identity,
      templates: ["standard-react", "tool-loop"],
      primaryMeridian: "central",
      spiritSegment: "mou",
      maxSteps: 20,
      meridians: [],
      // 挂载了 builtin:base / builtin:tool-meridian，投影会跳过对应模板经络（由它们代码定义）。
      plugins: BUILTIN_BODY_PLUGIN_REFS.map((ref) => ({ ref })),
      bindings: [],
    };
  }
  return {
    ...identity,
    primaryMeridian: "main",
    spiritSegment: "think",
    maxSteps: 20,
    // 一条单槽空主脉：满足"主脉成圈+元神段在主脉上"两条不变量，是用户自己加段体的画布。
    meridians: [{ name: "main", loop: true, slots: ["think"] }],
    plugins: [{ ref: "builtin:core-zang" }, { ref: "builtin:turn-runner" }],
    bindings: [],
  };
}
