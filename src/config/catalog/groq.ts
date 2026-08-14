import type { CatalogProvider } from "./types.js";

/** Groq 模型更新快，不内置模型清单，只提供 baseURL 和 key 环境变量。 */
export const groqCatalog: CatalogProvider = {
  id: "groq",
  name: "Groq",
  api: "openai-compatible",
  baseURL: "https://api.groq.com/openai/v1",
  env: ["GROQ_API_KEY"],
  models: {},
};
