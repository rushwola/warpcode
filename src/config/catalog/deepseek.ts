import type { CatalogProvider } from "./types.js";

export const deepseekCatalog: CatalogProvider = {
  id: "deepseek",
  name: "DeepSeek",
  api: "openai-compatible",
  baseURL: "https://api.deepseek.com/v1",
  env: ["DEEPSEEK_API_KEY"],
  models: {
    "deepseek-chat": { name: "DeepSeek Chat", limit: { context: 128_000, output: 8_192 } },
    "deepseek-reasoner": { name: "DeepSeek Reasoner", limit: { context: 128_000, output: 8_192 } },
  },
};
