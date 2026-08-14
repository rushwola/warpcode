import type { CatalogProvider } from "./types.js";

/**
 * OpenRouter 是开放模型市场，模型更新快且由用户选择，不内置模型清单——
 * 只提供 baseURL 和约定的 key 环境变量，模型由用户在 warpcode.jsonc 里声明，
 * 或在运行时经"provider/model"引用直接透传（context window 走全局兜底，可显式声明覆盖）。
 */
export const openrouterCatalog: CatalogProvider = {
  id: "openrouter",
  name: "OpenRouter",
  api: "openai-compatible",
  baseURL: "https://openrouter.ai/api/v1",
  env: ["OPENROUTER_API_KEY"],
  models: {},
};
