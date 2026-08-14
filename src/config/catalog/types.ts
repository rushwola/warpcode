/**
 * 内置 Provider Catalog 的类型。
 *
 * Catalog 是"已知 OpenAI-compatible 服务的默认值表"，让常见 provider 做到只填 key 就能用：
 * 内置 baseURL、约定的 key 环境变量名、已知模型的 context window 等。
 *
 * 用户在 warpcode.jsonc 里写的 providers 是对 catalog 的 partial patch（见 merge.ts）。
 */

/** catalog 中单个已知模型的定义。 */
export type CatalogModel = {
  /** 人类可读显示名；省略时用别名。 */
  name?: string;
  limit: {
    context: number;
    output?: number;
    input?: number;
  };
};

/** catalog 中单个 provider 的定义。 */
export type CatalogProvider = {
  id: string;
  name: string;
  /** v0.21 内置 catalog 全部走 openai-compatible adapter。 */
  api: "openai-compatible";
  baseURL: string;
  /**
   * 该 provider 常用的 key 环境变量名（按优先级排序）。
   *
   * 用户未在配置里声明 `env` 时，密钥查找链按这些变量名查找；
   * 本地无 key provider（如 ollama）为空数组。
   */
  env: string[];
  /** 已知模型：key 是规范模型别名（也是上游 ID）。 */
  models: Record<string, CatalogModel>;
};
