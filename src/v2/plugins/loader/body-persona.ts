/**
 * 人格（persona）解析与就绪检查（v2.1-L1）。
 *
 * persona 决定"这个人怎么说话、用哪个模型"，与经络能力结构分离。本模块是纯函数：
 * 不读文件、不碰脏腑，凭证查询以回调注入，node 环境直接可测。
 *
 * 红线：persona 只放模型选择与系统提示，**密钥绝不进人体**——就绪检查只回答
 * "当前环境有没有这个 provider 的凭证"，凭证本身留在 credentials 脏腑。
 */
import type { BodyManifest, BodyPersona } from "./body-manifest.js";

/** 取人体声明的人格；未声明返回 undefined（合法，人体可以只有结构没有人格）。 */
export function resolvePersona(manifest: BodyManifest): BodyPersona | undefined {
  return manifest.persona;
}

/**
 * 人体运行所需的全部 provider id：requires.providers 与 persona.llm.providerId 的并集。
 * 去重并保持声明顺序，错误提示可读。
 */
export function requiredProviders(manifest: BodyManifest): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const add = (id: unknown): void => {
    if (typeof id === "string" && id.trim() !== "" && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  };
  for (const id of manifest.requires?.providers ?? []) add(id);
  if (manifest.persona?.llm) add(manifest.persona.llm.providerId);
  return ids;
}

export interface BodyReadiness {
  /** 人体声明需要、但当前环境查不到凭证的 provider；空数组=可以跑 turn。 */
  missingProviders: string[];
  /** 人体完全没有 provider 需求（无 requires、persona 不指定 llm）时为 true。 */
  hasRequirements: boolean;
}

/**
 * 凭证就绪检查。hasCredential 由调用方接 credentials 脏腑（loader 知道内核，
 * 纯函数不直接依赖服务注册表），便于单测注入与未来替换凭证来源。
 */
export function checkBodyReadiness(
  manifest: BodyManifest,
  hasCredential: (providerId: string) => boolean,
): BodyReadiness {
  const required = requiredProviders(manifest);
  return {
    missingProviders: required.filter((id) => !hasCredential(id)),
    hasRequirements: required.length > 0,
  };
}
