import type { CatalogProvider } from "./types.js";

export const openaiCatalog: CatalogProvider = {
  id: "openai",
  name: "OpenAI",
  api: "openai-compatible",
  baseURL: "https://api.openai.com/v1",
  env: ["OPENAI_API_KEY"],
  models: {
    "gpt-4o": { name: "GPT-4o", limit: { context: 128_000, output: 16_384 } },
    "gpt-4o-mini": { name: "GPT-4o mini", limit: { context: 128_000, output: 16_384 } },
    "gpt-4-turbo": { name: "GPT-4 Turbo", limit: { context: 128_000, output: 4_096 } },
  },
};
