import type { CatalogProvider } from "./types.js";

/**
 * 本地 Ollama 服务：不需要 API key（env 为空数组），
 * 模型由用户在 warpcode.jsonc 中声明（pull 了哪些模型因人而异）。
 */
export const ollamaCatalog: CatalogProvider = {
  id: "ollama",
  name: "Ollama (local)",
  api: "openai-compatible",
  baseURL: "http://localhost:11434/v1",
  env: [],
  models: {},
};
